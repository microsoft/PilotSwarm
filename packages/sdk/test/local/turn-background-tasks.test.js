import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedSession, TURN_INACTIVITY_ERROR_MARKER } from "../../src/managed-session.ts";
import { LiveTurnControl } from "../../src/turn-control.ts";
import { fakeProcessHost } from "../helpers/fake-process-host.mjs";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

const PROBE_BOUND_MS = 5_000;
const REMINDER_MS = 15 * 60_000;
const ABORT_BOUND_MS = 5_000;

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

class FakeCopilotSession {
    catchAllHandlers = [];
    listeners = new Map();
    sent = [];
    aborted = false;
    abortImpl = () => { this.aborted = true; };
    onSend = () => {};
    rpc = {
        tasks: {
            list: vi.fn(async () => ({ tasks: [] })),
            cancel: vi.fn(async () => ({ cancelled: true })),
        },
    };

    on(eventTypeOrHandler, handler) {
        if (typeof eventTypeOrHandler === "function") {
            this.catchAllHandlers.push(eventTypeOrHandler);
            return () => {
                this.catchAllHandlers = this.catchAllHandlers.filter((h) => h !== eventTypeOrHandler);
            };
        }
        const handlers = this.listeners.get(eventTypeOrHandler) ?? [];
        handlers.push(handler);
        this.listeners.set(eventTypeOrHandler, handlers);
        return () => {
            const current = this.listeners.get(eventTypeOrHandler) ?? [];
            this.listeners.set(eventTypeOrHandler, current.filter((h) => h !== handler));
        };
    }

    registerTools(tools) { this.tools = tools; }

    emit(eventType, payload = {}) {
        const data = payload?.data ?? payload;
        for (const handler of [...this.catchAllHandlers]) handler({ type: eventType, data });
        for (const handler of [...(this.listeners.get(eventType) ?? [])]) handler({ type: eventType, data });
    }

    async send(msg) {
        this.sent.push(msg);
        return await this.onSend(msg);
    }

    abort() { return this.abortImpl(); }
}

function makeToolHarness({ tasks = [], listImpl, config = { signalsTurn: true, workspaceTools: true }, controlToolBridge, onEvent, trace, mayStillSend } = {}) {
    const fake = new FakeCopilotSession();
    fake.rpc.tasks.list = vi.fn(listImpl ?? (async () => ({ tasks })));
    const managed = new ManagedSession("bg-task-tool-test", fake, config);
    const state = { session: fake, pendingActions: [], queuedActions: [], subAgents: [], waitThreshold: 0 };
    const handlers = managed.buildToolHandlers(state, {
        ...(controlToolBridge !== undefined ? { controlToolBridge } : {}),
        ...(onEvent !== undefined ? { onEvent } : {}),
        ...(trace !== undefined ? { trace } : {}),
        ...(mayStillSend !== undefined ? { mayStillSend } : {}),
    });
    return {
        fake, managed, state,
        call: (name, args = {}) => {
            const tool = handlers.find((entry) => entry.name === name);
            if (!tool) throw new Error(`Tool not registered: ${name}`);
            return tool.handler(args);
        },
    };
}

function taskRpcFake(initialTasks) {
    const state = { tasks: [...initialTasks] };
    const list = vi.fn(async () => ({ tasks: [...state.tasks] }));
    const cancel = vi.fn(async ({ id }) => {
        state.tasks = state.tasks.filter((task) => String(task.id) !== String(id));
        return { cancelled: true };
    });
    return { rpc: { tasks: { list, cancel } }, list, cancel, state };
}

function makeTurnControlBinding() {
    const live = new LiveTurnControl({ sessionId: "s", turn: 1, start: 0, abort: async () => {}, record: async () => {} });
    return {
        attach: (port) => live.attach(port),
        heldStop: () => live.heldStop(),
        gateOpened: () => live.gateOpened(),
        detach: () => live.detach(),
    };
}

describe("issues #467 & #625: background task wait guards, stale wait drop, row state, and reminder (fake timers)", () => {
    afterEach(() => { vi.useRealTimers(); });

    it.each([
        ["wait", { seconds: 60, reason: "poll build" }],
        ["wait_on_worker", { seconds: 60, reason: "poll local build" }],
        ["wait_for_signal", { names: ["done"], timeout_seconds: 60 }],
        ["wait_for_any", { names: ["done"], timeout_seconds: 60 }],
        ["wait_for_agents", { agent_ids: ["child-1"] }],
        ["ask_user", { question: "Continue?" }],
    ])("refuses %s with a failure result while an attached running shell exists", async (toolName, args) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-28T10:00:45.000Z"));
        const onEvent = vi.fn();
        const resolveWaitForAgents = vi.fn(async () => ["child-1"]);
        const h = makeToolHarness({
            tasks: [{ id: "shell-7", type: "shell", status: "running", attachmentMode: "attached", description: "long build", startedAt: "2026-12-28T10:00:00.000Z" }],
            onEvent,
            controlToolBridge: { resolveWaitForAgents },
        });

        const result = await h.call(toolName, args);
        expect(result).toMatchObject({ resultType: "failure" });
        expect(result.error).toContain("shell-7");
        expect(result.error).toContain("long build");
        expect(result.error).toContain("45s");
        expect(result.error).toMatch(/stop_bash|stop/i);
        expect(result.error).toMatch(/detach/i);
        expect(result.error).toMatch(/do not call/i);
        expect(h.state.pendingActions).toEqual([]);
        expect(onEvent).not.toHaveBeenCalled();
        expect(resolveWaitForAgents).not.toHaveBeenCalled();
    });

    it("refuses wait while a native agent task has status running, and never leaks raw command text when description is absent", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-28T10:02:00.000Z"));
        const h = makeToolHarness({
            tasks: [
                { id: "agent-2", type: "agent", status: "running", description: "search repo", startedAt: "2026-12-28T10:00:00.000Z" },
                { id: "shell-raw", type: "shell", status: "running", attachmentMode: "attached", command: "curl -H 'Authorization: secret-token'", startedAt: "2026-12-28T10:01:00.000Z" },
            ],
        });

        const result = await h.call("wait", { seconds: 60, reason: "check later" });
        expect(result).toMatchObject({ resultType: "failure" });
        expect(result.error).toContain("agent-2");
        expect(result.error).toContain("search repo");
        expect(result.error).toContain("shell-raw");
        expect(result.error).toContain("(no description)");
        expect(result.error).not.toContain("secret-token");
        expect(h.state.pendingActions).toEqual([]);
    });

    it("refuses wait while attached + detached + idle tasks coexist (naming only attached), then accepts once attached finishes", async () => {
        const listState = {
            tasks: [
                { id: "srv-1", type: "shell", status: "running", attachmentMode: "detached", description: "dev server", startedAt: new Date().toISOString() },
                { id: "ag-idle", type: "agent", status: "idle", description: "finished explorer", startedAt: new Date().toISOString() },
                { id: "att-1", type: "shell", status: "running", attachmentMode: "attached", description: "compiling", startedAt: new Date().toISOString() },
            ],
        };
        const h = makeToolHarness({ listImpl: async () => ({ tasks: [...listState.tasks] }) });

        const refused = await h.call("wait_on_worker", { seconds: 60, reason: "server running" });
        expect(refused).toMatchObject({ resultType: "failure" });
        expect(refused.error).toContain("att-1");
        expect(refused.error).not.toContain("srv-1");
        expect(refused.error).not.toContain("ag-idle");
        expect(h.state.pendingActions).toEqual([]);

        listState.tasks = listState.tasks.filter((t) => t.id !== "att-1");
        const accepted = await h.call("wait_on_worker", { seconds: 60, reason: "server running" });
        expect(typeof accepted).toBe("string");
        expect(accepted).toContain("wait_on_worker acknowledged");
        expect(h.state.pendingActions).toHaveLength(1);
    });

    it("rechecks turn boundary and Stop synchronously after async probe and resolveWaitForAgents, returning failureToolResult on post-await refusal", async () => {
        // 1. Overlapping parallel wait(60) + ask_user with held probes: only the first wins; loser gets resultType='failure'.
        const probe1 = deferred(), probe2 = deferred();
        let probeCalls = 0;
        const events = [];
        const h1 = makeToolHarness({
            listImpl: () => (++probeCalls === 1 ? probe1.promise : probe2.promise),
            onEvent: (e) => events.push(e),
        });
        const pWait = h1.call("wait", { seconds: 60, reason: "first" });
        const pAsk = h1.call("ask_user", { question: "second?" });
        probe1.resolve({ tasks: [] });
        probe2.resolve({ tasks: [] });
        const [rWait, rAsk] = await Promise.all([pWait, pAsk]);
        expect(rWait).toContain("wait acknowledged");
        expect(rAsk).toMatchObject({ resultType: "failure" });
        expect(rAsk.error).toContain("ask_user was not executed");
        expect(h1.state.pendingActions).toHaveLength(1);
        expect(events.map((e) => e.eventType)).toEqual(["session.wait_started"]);

        // 2. Stop arrives while wait probe is held: refused with failureToolResult, no start event or pending action.
        const heldProbe = deferred();
        const stopEvents = [];
        let maySend = true;
        const h2 = makeToolHarness({ listImpl: () => heldProbe.promise, onEvent: (e) => stopEvents.push(e), mayStillSend: () => maySend });
        const pWaitStop = h2.call("wait", { seconds: 60, reason: "stopped mid-probe" });
        maySend = false;
        heldProbe.resolve({ tasks: [] });
        const rWaitStop = await pWaitStop;
        expect(rWaitStop).toMatchObject({ resultType: "failure" });
        expect(rWaitStop.error).toContain("wait was not executed");
        expect(h2.state.pendingActions).toEqual([]);
        expect(stopEvents).toEqual([]);

        // 3. Deterministic signal from inside resolveWaitForAgents proves the post-resolution check runs after resolver starts.
        const resolverStarted = deferred(), resolveGate = deferred();
        const resolveWaitForAgents = vi.fn(() => { resolverStarted.resolve(); return resolveGate.promise; });
        const h3 = makeToolHarness({ tasks: [], controlToolBridge: { resolveWaitForAgents } });
        const pAgents = h3.call("wait_for_agents", { agent_ids: ["c1"] });
        await resolverStarted.promise;
        h3.state.pendingActions.push({ type: "wait", seconds: 30, reason: "raced" });
        resolveGate.resolve(["c1"]);
        const rAgents = await pAgents;
        expect(resolveWaitForAgents).toHaveBeenCalledTimes(1);
        expect(rAgents).toMatchObject({ resultType: "failure" });
        expect(rAgents.error).toContain("wait_for_agents was not executed");
        expect(h3.state.pendingActions).toHaveLength(1);
    });

    it("accepts wait and logs when rpc.tasks.list() times out or throws synchronously, and watchdog/guard cleanup survive synchronous throws", async () => {
        vi.useFakeTimers();

        // 1. Probe timeout on wait
        const logs1 = [];
        const h1 = makeToolHarness({ listImpl: () => new Promise(() => {}), trace: (m) => logs1.push(m) });
        const p1 = h1.call("wait", { seconds: 60, reason: "probe hung" });
        await vi.advanceTimersByTimeAsync(PROBE_BOUND_MS + 100);
        expect(await p1).toContain("wait acknowledged");
        expect(logs1.some((l) => /wait/.test(l) && /5000ms/.test(l))).toBe(true);

        // 2. Synchronous throw from rpc.tasks.list() on wait
        const logs2 = [];
        const h2 = makeToolHarness({ listImpl: () => { throw new Error("sync list boom"); }, trace: (m) => logs2.push(m) });
        expect(await h2.call("wait", { seconds: 60, reason: "sync throw" })).toContain("wait acknowledged");
        expect(logs2.some((l) => l.includes("sync list boom"))).toBe(true);

        // 3. Synchronous throw on inactivity watchdog -> settles with inactivity error instead of unhandled rejection
        const fake3 = new FakeCopilotSession();
        fake3.rpc.tasks.list = vi.fn(() => { throw new Error("sync watchdog boom"); });
        const m3 = new ManagedSession("sync-throw-watchdog", fake3, { turnInactivityTimeoutMs: 3_000, turnTimeoutMs: 60_000 });
        const t3 = m3.runTurn("work");
        await vi.advanceTimersByTimeAsync(3_500);
        const r3 = await t3;
        expect(r3.type).toBe("error");
        expect(r3.message).toContain(TURN_INACTIVITY_ERROR_MARKER);

        // 4. Synchronous throw during turn-timeout pre-abort probe -> still calls abort() and settles cleanly!
        const fake4 = new FakeCopilotSession();
        fake4.rpc.tasks.list = vi.fn(() => { throw new Error("sync timeout boom"); });
        const m4 = new ManagedSession("sync-throw-timeout", fake4, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 2_000 });
        const t4 = m4.runTurn("work");
        await vi.advanceTimersByTimeAsync(2_500);
        const r4 = await t4;
        expect(r4.type).toBe("error");
        expect(r4.message).toContain("taking too long");
        expect(fake4.aborted).toBe(true);
    });

    describe("controls after an idle that came before the reminder was confirmed", () => {
        const shell = (id) => ({ id, type: "shell", status: "running", attachmentMode: "attached", description: id, startedAt: new Date().toISOString() });
        /** A turn whose reminder is sent while its command ends: the CLI goes idle, then takes the reminder and works on. */
        async function resumedTurn({ earlyIdle = true, control, before = false }) {
            vi.useFakeTimers();
            const fake = new FakeCopilotSession(), reminder = deferred(), rpc = taskRpcFake([shell("sh-1")]);
            fake.rpc = rpc.rpc;
            fake.onSend = (msg) => {
                if (msg.mode === "immediate") return msg.prompt === "change the plan" ? "steer-1" : reminder.promise;
                queueMicrotask(() => {
                    fake.emit("assistant.turn_start"); fake.emit("assistant.message", { content: "Started." });
                    fake.emit("assistant.turn_end"); fake.emit("assistant.idle");
                });
                return "first";
            };
            fake.abortImpl = () => { fake.aborted = true; fake.emit("session.idle", { aborted: true }); };
            const managed = new ManagedSession("early-idle", fake, { waitThreshold: 0, turnInactivityTimeoutMs: 0, turnTimeoutMs: 60 * 60_000 });
            const confirmed = [];
            const live = new LiveTurnControl({
                sessionId: "early-idle", turn: 1, start: 0,
                // As the activity does for a Stop: it aborts the run and ends the commands of the turn.
                abort: async (reason) => { managed.requestStop(reason); managed.abort(); await managed.cancelBackgroundTasks({ rounds: 1 }); },
                record: async (type, data) => { confirmed.push(data.seq); },
            });
            const done = managed.runTurn("run build", { turnIndex: 1, turnControl: live });
            await vi.advanceTimersByTimeAsync(REMINDER_MS + 100);
            expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(1);
            rpc.state.tasks = [];
            const send = async () => { void live.enqueue([{ seq: 7, ...control }]); await vi.advanceTimersByTimeAsync(10); };
            if (earlyIdle) fake.emit("session.idle");
            if (before) { await send(); expect(fake.aborted).toBe(false); expect(fake.sent).toHaveLength(2); }
            fake.emit("user.message", { messageId: "reminder-1" });
            reminder.resolve("reminder-1");
            await vi.advanceTimersByTimeAsync(10);
            rpc.state.tasks = [shell("sh-2")];
            fake.emit("assistant.turn_start");
            await vi.advanceTimersByTimeAsync(10);
            if (!before) await send();
            return { fake, rpc, live, confirmed, done };
        }

        it.each([[false, false], [true, false], [true, true]])("a Stop ends the turn and its command (early idle: %s, sent before the new step: %s)", async (earlyIdle, before) => {
            const { fake, rpc, done } = await resumedTurn({ earlyIdle, before, control: { kind: "stop", text: "user stop" } });
            expect(fake.aborted).toBe(true);
            await vi.advanceTimersByTimeAsync(10_000);
            expect(rpc.cancel).toHaveBeenCalledWith({ id: "sh-2" });
            expect((await done).type).toBe("stopped");
        });

        it.each([[false, false], [true, false], [true, true]])("a steer reaches the turn (early idle: %s, sent before the new step: %s)", async (earlyIdle, before) => {
            const { fake, rpc, live, confirmed, done } = await resumedTurn({ earlyIdle, before, control: { kind: "steer", text: "change the plan" } });
            expect(fake.sent.at(-1)).toEqual({ prompt: "change the plan", mode: "immediate" });
            fake.emit("user.message", { messageId: "steer-1" });
            fake.emit("assistant.turn_start");
            fake.emit("assistant.message", { content: "New plan." });
            fake.emit("assistant.turn_end");
            rpc.state.tasks = [];
            fake.emit("session.idle");
            await vi.advanceTimersByTimeAsync(10);
            expect(await done).toMatchObject({ type: "completed", content: "New plan." });
            expect(confirmed).toEqual([7]);
            expect(live.cursor).toBe(7);
        });

        it("sends no steer when the turn ends without a new step", async () => {
            vi.useFakeTimers();
            const fake = new FakeCopilotSession();
            fake.onSend = () => { queueMicrotask(() => { fake.emit("assistant.turn_start"); fake.emit("assistant.message", { content: "Done." }); fake.emit("session.idle"); }); return "first"; };
            const managed = new ManagedSession("plain-idle", fake, { waitThreshold: 0 });
            const live = new LiveTurnControl({ sessionId: "plain-idle", turn: 1, start: 0, abort: async () => {}, record: async () => {} });
            const done = managed.runTurn("go", { turnIndex: 1, turnControl: live });
            fake.on("session.idle", () => { void live.enqueue([{ seq: 1, kind: "steer", text: "too late" }]); });
            await vi.advanceTimersByTimeAsync(10);
            expect(await done).toMatchObject({ type: "completed", content: "Done." });
            expect(fake.sent).toHaveLength(1);
        });
    });

    describe("a turn that gets the reminder first and the request for a shorter reply last (#467, #629)", () => {
        const BIG = "a long line of text\n".repeat(20_000);
        const shell = (id) => ({ id, type: "shell", status: "running", attachmentMode: "attached", description: id, startedAt: new Date().toISOString() });
        /** Runs the turn up to `stopAt` and sends a Stop there. */
        async function turnWithBoth(stopAt) {
            vi.useFakeTimers();
            const fake = new FakeCopilotSession(), rpc = taskRpcFake([shell("sh-1")]);
            fake.rpc = rpc.rpc;
            fake.onSend = () => `m${fake.sent.length}`;
            fake.abortImpl = () => { fake.aborted = true; fake.emit("session.idle", { aborted: true }); };
            const managed = new ManagedSession("both", fake, { waitThreshold: 0, turnInactivityTimeoutMs: 0, turnTimeoutMs: 3 * 60 * 60_000 });
            const live = new LiveTurnControl({
                sessionId: "both", turn: 1, start: 0,
                abort: async (reason) => { managed.requestStop(reason); managed.abort(); await managed.cancelBackgroundTasks({ rounds: 1 }); },
                record: async () => {},
            });
            const done = managed.runTurn("run build", { turnIndex: 1, turnControl: live });
            const tick = (ms = 10) => vi.advanceTimersByTimeAsync(ms);
            const says = (content) => { fake.emit("assistant.turn_start"); fake.emit("assistant.message", { content }); fake.emit("assistant.turn_end"); };
            const end = async () => { rpc.state.tasks = []; fake.emit("session.idle"); await tick(); };
            const at = async (place) => {
                if (place !== stopAt) return false;
                void live.enqueue([{ seq: 7, kind: "stop", text: "user stop" }]);
                await tick(10_000);
                return true;
            };
            const run = async () => {
                await tick();
                says("Started."); fake.emit("assistant.idle");
                await tick(REMINDER_MS + 100);
                expect(fake.sent[1]).toMatchObject({ mode: "immediate" });
                fake.emit("user.message", { messageId: "m2" });
                says(BIG);
                if (await at("after the reminder")) return;
                await end();
                expect(fake.sent[2].mode, "the request starts a new run").toBeUndefined();
                expect(fake.sent[2].prompt).toMatch(/short/i);
                if (await at("after the request, before the model starts on it")) return;
                says(BIG);
                if (await at("while the model answers the request")) return;
                await end();
                expect(fake.sent).toHaveLength(4);
                rpc.state.tasks = [shell("sh-2")];
                says("Short."); fake.emit("assistant.idle");
                if (await at("while a command of the second request holds the turn")) return;
                await tick(REMINDER_MS + 100);
                expect(fake.sent[4]).toMatchObject({ mode: "immediate" });
                expect(fake.sent[4].prompt).toContain("sh-2");
                fake.emit("user.message", { messageId: "m5" });
                says("Short, and the command still runs.");
                if (await at("after the reminder that follows the request")) return;
                await end();
            };
            await run();
            return { fake, rpc, result: await done };
        }

        it("sends each of them once for its cause, and ends with the last reply", async () => {
            const { fake, result } = await turnWithBoth(null);
            expect(result).toMatchObject({ type: "completed", content: "Short, and the command still runs." });
            expect(fake.sent.map((m) => m.mode ?? "new run")).toEqual(["new run", "immediate", "new run", "new run", "immediate"]);
        });

        it.each([
            ["after the reminder", 2, "sh-1"],
            ["after the request, before the model starts on it", 3],
            ["while the model answers the request", 3],
            ["while a command of the second request holds the turn", 4, "sh-2"],
            ["after the reminder that follows the request", 5, "sh-2"],
        ])("a Stop works %s", async (stopAt, sends, command) => {
            const { fake, rpc, result } = await turnWithBoth(stopAt);
            expect(fake.aborted).toBe(true);
            expect(result.type).toBe("stopped");
            expect(fake.sent, "nothing is sent after the Stop").toHaveLength(sends);
            if (command) expect(rpc.cancel).toHaveBeenCalledWith({ id: command });
        });
    });

    it("drops a stale stored wait on a new step after assistant.idle, including when an earlier unsettled session.idle occurred before confirmation", async () => {
        vi.useFakeTimers();
        const logs = [];
        const fake = new FakeCopilotSession();
        const sendGate = deferred();
        let waitListHung = true;
        fake.rpc.tasks.list = vi.fn(() => (waitListHung
            ? new Promise(() => {})
            : Promise.resolve({ tasks: [{ id: "sh-1", type: "shell", status: "running", attachmentMode: "attached", description: "bg", startedAt: new Date().toISOString() }] })));
        const managed = new ManagedSession("stale-wait-unsettled-idle", fake, {
            waitThreshold: 0,
            turnInactivityTimeoutMs: 0,
            turnTimeoutMs: 60 * 60_000,
        });

        let checkAgentsResult;
        fake.onSend = (msg) => {
            if (msg?.mode === "immediate") return sendGate.promise;
            void (async () => {
                fake.emit("assistant.turn_start", {});
                const waitTool = fake.tools.find((t) => t.name === "wait");
                const ack = await waitTool.handler({ seconds: 60, reason: "stale" });
                expect(ack).toContain("wait acknowledged");
                waitListHung = false;
                fake.emit("assistant.message", { content: "Pausing briefly." });
                fake.emit("assistant.turn_end", {});
                fake.emit("assistant.idle", {});
            })();
            return "init-1";
        };

        const turnPromise = managed.runTurn("run build", {
            trace: (msg) => logs.push(msg),
            controlToolBridge: { checkAgents: async () => "bridge-ran-ok" },
        });
        // Wait probe times out (5s), assistant.idle fires, then 15m reminder starts in flight.
        await vi.advanceTimersByTimeAsync(PROBE_BOUND_MS + REMINDER_MS + 100);
        expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(1);

        // Unsettled session.idle arrives while reminder send is still in flight -> turn MUST NOT settle and MUST keep pendingWaitStaleAfterIdle!
        fake.emit("session.idle", {});
        fake.emit("user.message", { messageId: "rem-stale-1" });
        sendGate.resolve("rem-stale-1");
        await vi.advanceTimersByTimeAsync(10);

        // Next step starts after the unsettled session.idle: stale wait MUST still be dropped!
        fake.emit("assistant.turn_start", {});
        const checkAgents = fake.tools.find((t) => t.name === "check_agents");
        checkAgentsResult = await checkAgents.handler({});
        fake.emit("assistant.message", { content: "FINAL_ANSWER_AFTER_UNSETTLED_IDLE" });
        fake.emit("assistant.turn_end", {});
        fake.emit("assistant.idle", {});
        fake.emit("session.idle", {});

        const result = await turnPromise;
        expect(checkAgentsResult).toBe("bridge-ran-ok");
        expect(result.type).toBe("completed");
        expect(result.content).toBe("FINAL_ANSWER_AFTER_UNSETTLED_IDLE");
        expect(logs.some((line) => /dropped stale/i.test(line) && /wait/.test(line))).toBe(true);
    });

    it("keeps the CMS session row running during the turn on wait_started and input_required_started, updating only at turn end", async () => {
        const updateSession = vi.fn(async () => {});
        const completeTurnWriteback = vi.fn(async () => false);
        let sawMidTurnWaiting = false;

        const harness = makeRunTurnHarness({
            catalogExtras: { updateSession, completeTurnWriteback },
            turn: async (opts) => {
                opts.onEvent?.({ eventType: "session.wait_started", data: { seconds: 60, reason: "pause", preserveWorkerAffinity: true } });
                opts.onEvent?.({ eventType: "session.input_required_started", data: { question: "Proceed?" } });
                await new Promise((r) => setTimeout(r, 20));
                sawMidTurnWaiting = updateSession.mock.calls.some(([, patch]) => patch?.state === "waiting" || patch?.state === "input_required");
                return { type: "wait", seconds: 60, reason: "pause", preserveWorkerAffinity: true, events: [] };
            },
        });

        const result = await harness.runTurn("row-state-session");
        expect(result.type).toBe("wait");
        expect(sawMidTurnWaiting).toBe(false);
        expect(completeTurnWriteback).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "row-state-session", state: "waiting", waitReason: "pause" }));
    });

    it("inactivity check ignores detached shells and idle agent entries, while WORKSPACE_BUSY still counts them", async () => {
        vi.useFakeTimers();
        const detachedAndIdle = [
            { id: "d1", type: "shell", status: "running", attachmentMode: "detached", description: "bg server" },
            { id: "a1", type: "agent", status: "idle", description: "done subagent" },
        ];
        const fake = new FakeCopilotSession();
        fake.rpc = taskRpcFake(detachedAndIdle).rpc;
        const managed = new ManagedSession("detached-idle-inactivity", fake, { turnInactivityTimeoutMs: 3_000 });
        const turn = managed.runTurn("prompt");
        await vi.advanceTimersByTimeAsync(3_500);
        const result = await turn;
        expect(result.type).toBe("error");
        expect(result.message).toContain(TURN_INACTIVITY_ERROR_MARKER);

        const h = makeToolHarness({
            tasks: detachedAndIdle,
            controlToolBridge: { checkWorkspace: vi.fn(async () => ({ ok: true, path: "/ws/new", extras: [] })) },
        });
        expect(await h.call("set_session_workspace", { root: "home", folder: "next" })).toContain("WORKSPACE_BUSY");
    });

    it.each([false, true])("reminder confirmation requires a later session.idle for send->idle->confirm, idle->confirm->send, and settles cleanly if send rejects after session.idle (withTurnControl=%s)", async (withTurnControl) => {
        vi.useFakeTimers();
        for (const order of ["send-idle-confirm", "idle-confirm-send", "send-idle-reject"]) {
            const fake = new FakeCopilotSession();
            fake.rpc = taskRpcFake([{ id: "sh-1", type: "shell", status: "running", attachmentMode: "attached", description: "build", startedAt: new Date().toISOString() }]).rpc;
            const sendGate = deferred();
            fake.onSend = (msg) => {
                if (msg?.mode === "immediate") {
                    if (order === "send-idle-confirm") return Promise.resolve("rem-msg-1");
                    return sendGate.promise;
                }
                fake.emit("assistant.turn_start", {});
                fake.emit("assistant.message", { content: "Initial." });
                fake.emit("assistant.turn_end", {});
                fake.emit("assistant.idle", {});
                return "init-msg";
            };
            const managed = new ManagedSession(`rem-${order}-${withTurnControl}`, fake, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 60 * 60_000 });
            const turnControl = withTurnControl ? makeTurnControlBinding() : undefined;

            let settled = false;
            const turn = managed.runTurn("start", { ...(turnControl ? { turnControl } : {}) });
            void turn.then(() => { settled = true; });

            await vi.advanceTimersByTimeAsync(REMINDER_MS + 10);
            expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(1);

            if (order === "send-idle-confirm") {
                fake.emit("session.idle", {});
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                fake.emit("user.message", { messageId: "rem-msg-1" });
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                fake.emit("assistant.message", { content: "AFTER_REMINDER" });
                fake.emit("session.idle", {});
            } else if (order === "idle-confirm-send") {
                fake.emit("session.idle", {});
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                fake.emit("user.message", { messageId: "rem-msg-2" });
                sendGate.resolve("rem-msg-2");
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                fake.emit("assistant.message", { content: "AFTER_REMINDER" });
                fake.emit("session.idle", {});
            } else {
                // Command finished and session.idle arrived while reminder send was in flight, then send() rejected -> MUST settle immediately!
                fake.emit("session.idle", {});
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                sendGate.reject(new Error("connection busy"));
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(true);
            }

            const result = await turn;
            expect(result.type).toBe("completed");
            expect(result.content).toBe(order === "send-idle-reject" ? "Initial." : "AFTER_REMINDER");
        }
    });

    it("invalidates pending reminder on guard expiry (while abort hangs) and across new idle generations during a held probe", async () => {
        vi.useFakeTimers();

        // 1. Guard fires 1s before 15m reminder while abort hangs: reminder must NOT fire during teardown.
        const fake1 = new FakeCopilotSession();
        fake1.abortImpl = () => new Promise(() => {});
        fake1.rpc = taskRpcFake([{ id: "sh-guard", type: "shell", status: "running", attachmentMode: "attached", description: "slow", startedAt: new Date().toISOString() }]).rpc;
        fake1.onSend = () => {
            fake1.emit("assistant.turn_start", {});
            fake1.emit("assistant.message", { content: "Done." });
            fake1.emit("assistant.turn_end", {});
            fake1.emit("assistant.idle", {});
            return "init";
        };
        const m1 = new ManagedSession("rem-guard-race", fake1, { turnInactivityTimeoutMs: 0, turnTimeoutMs: REMINDER_MS - 1_000 });
        const t1 = m1.runTurn("work");
        await vi.advanceTimersByTimeAsync(REMINDER_MS + ABORT_BOUND_MS + 3_000);
        expect((await t1).type).toBe("error");
        expect(fake1.sent.filter((m) => m.mode === "immediate")).toHaveLength(0);

        // 2. Step changes while gen-1 reminder probe is held: stale gen-1 probe must NOT remind gen-2.
        const probeGen1 = deferred();
        let calls = 0;
        const fake2 = new FakeCopilotSession();
        fake2.rpc.tasks.list = vi.fn(() => (++calls === 1 ? probeGen1.promise : Promise.resolve({ tasks: [] })));
        fake2.onSend = () => {
            fake2.emit("assistant.turn_start", {});
            fake2.emit("assistant.message", { content: "Step 1." });
            fake2.emit("assistant.turn_end", {});
            fake2.emit("assistant.idle", {});
            return "init";
        };
        const m2 = new ManagedSession("rem-gen-race", fake2, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 60 * 60_000 });
        const t2 = m2.runTurn("work");
        await vi.advanceTimersByTimeAsync(REMINDER_MS + 10);
        expect(calls).toBe(1);
        fake2.emit("assistant.turn_start", {});
        fake2.emit("assistant.message", { content: "Step 2." });
        fake2.emit("assistant.turn_end", {});
        fake2.emit("assistant.idle", {});
        probeGen1.resolve({ tasks: [{ id: "sh-gen", type: "shell", status: "running", attachmentMode: "attached", description: "gen-job", startedAt: new Date().toISOString() }] });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fake2.sent.filter((m) => m.mode === "immediate")).toHaveLength(0);
        fake2.emit("session.idle", {});
        expect((await t2).type).toBe("completed");
    });

    it("forgotten command without wait: logs each check, no reminder at 14m59s, one reminder at 15m, no second reminder, no auto-kill, ends at turn limit naming command", async () => {
        vi.useFakeTimers();
        const startedAt = new Date("2026-12-28T10:00:00.000Z");
        vi.setSystemTime(startedAt);
        const logs = [];
        const fake = new FakeCopilotSession();
        const { rpc, cancel } = taskRpcFake([{ id: "sh-99", type: "shell", status: "running", attachmentMode: "attached", description: "find / -name foo", startedAt: startedAt.toISOString() }]);
        fake.rpc = rpc;
        fake.onSend = (msg) => {
            if (msg?.mode === "immediate") {
                fake.emit("user.message", { messageId: "rem-1" });
                fake.emit("assistant.turn_start", {});
                fake.emit("assistant.message", { content: "Leaving it running." });
                fake.emit("assistant.turn_end", {});
                fake.emit("assistant.idle", {});
                return "rem-1";
            }
            fake.emit("assistant.turn_start", {});
            fake.emit("assistant.message", { content: "Done with my answer." });
            fake.emit("assistant.turn_end", {});
            fake.emit("assistant.idle", {});
            return "init-1";
        };
        const managed = new ManagedSession("forgotten-cmd", fake, { turnInactivityTimeoutMs: 5 * 60_000, turnTimeoutMs: 35 * 60_000 });

        let settled = false;
        const turn = managed.runTurn("do work", { trace: (msg) => logs.push(msg) });
        void turn.then(() => { settled = true; });

        // Immediately before 15m (14m 59s): live logs exist (5m, 10m), zero reminders yet, no kill.
        await vi.advanceTimersByTimeAsync(REMINDER_MS - 1_000);
        expect(settled).toBe(false);
        expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(0);
        expect(logs.filter((l) => l.includes("sh-99") && l.includes("find / -name foo")).length).toBeGreaterThanOrEqual(2);

        // At 15m (+2s): ONE reminder sent naming command.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(settled).toBe(false);
        const reminders = fake.sent.filter((m) => m.mode === "immediate");
        expect(reminders).toHaveLength(1);
        expect(reminders[0].prompt).toContain("sh-99");
        expect(reminders[0].prompt).toContain("find / -name foo");

        // Another 16m past second assistant.idle: NO second reminder, still no kill.
        await vi.advanceTimersByTimeAsync(16 * 60_000);
        expect(settled).toBe(false);
        expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(1);

        // At 35m turnTimeoutMs: ends command and logs ended command name/id.
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(settled).toBe(true);
        const result = await turn;
        expect(result.type).toBe("error");
        expect(result.message).toContain("taking too long");
        expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ id: "sh-99" }));
        expect(logs.some((l) => /ended/i.test(l) && l.includes("sh-99") && l.includes("find / -name foo"))).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("long command that ends by itself after the 15m reminder completes the turn normally", async () => {
        vi.useFakeTimers();
        const startedAt = new Date("2026-12-28T10:00:00.000Z");
        vi.setSystemTime(startedAt);
        const fake = new FakeCopilotSession();
        const { rpc, state } = taskRpcFake([{ id: "build-4", type: "shell", status: "running", attachmentMode: "attached", description: "cargo build --release", startedAt: startedAt.toISOString() }]);
        fake.rpc = rpc;
        fake.onSend = (msg) => {
            if (msg?.mode === "immediate") {
                fake.emit("user.message", { messageId: "rem-1" });
                fake.emit("assistant.turn_start", {});
                fake.emit("assistant.message", { content: "Build is still running, letting it finish." });
                fake.emit("assistant.turn_end", {});
                fake.emit("assistant.idle", {});
                return "rem-1";
            }
            fake.emit("assistant.turn_start", {});
            fake.emit("assistant.message", { content: "Build started." });
            fake.emit("assistant.turn_end", {});
            fake.emit("assistant.idle", {});
            return "init-1";
        };
        const managed = new ManagedSession("long-cmd-finishes", fake, { turnInactivityTimeoutMs: 5 * 60_000, turnTimeoutMs: 30 * 60_000 });

        const turn = managed.runTurn("build release");
        await vi.advanceTimersByTimeAsync(REMINDER_MS + 60_000);
        expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(4 * 60_000);
        state.tasks = [];
        fake.emit("assistant.turn_start", {});
        fake.emit("assistant.message", { content: "Release build succeeded." });
        fake.emit("assistant.turn_end", {});
        fake.emit("assistant.idle", {});
        fake.emit("session.idle", {});

        const result = await turn;
        expect(result.type).toBe("completed");
        expect(result.content).toBe("Release build succeeded.");
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
        ["timeout", "hung"],
        ["timeout", "rejected"],
        ["inactivity", "hung"],
        ["inactivity", "rejected"],
    ])("bounds %s guard %s abort(), evicts unsettled handle, and runs the next turn on a fresh ManagedSession (never reusing handle 1)", async (guardKind, abortKind) => {
        vi.useFakeTimers();
        const logs = [];
        const fake1 = new FakeCopilotSession();
        fake1.abortImpl = abortKind === "hung"
            ? () => new Promise(() => {})
            : () => Promise.reject(new Error("abort rpc failed"));
        fake1.rpc = taskRpcFake([]).rpc;
        const managed1 = new ManagedSession(`unsettled-${guardKind}-${abortKind}`, fake1, {
            turnInactivityTimeoutMs: guardKind === "inactivity" ? 2_000 : 0,
            turnTimeoutMs: guardKind === "timeout" ? 2_000 : 60_000,
        });

        const fake2 = new FakeCopilotSession();
        fake2.onSend = () => {
            queueMicrotask(() => {
                fake2.emit("assistant.message", { content: "FRESH_SESSION_TURN_2" });
                fake2.emit("session.idle", {});
            });
            return "msg-fresh";
        };
        const managed2 = new ManagedSession(`unsettled-${guardKind}-${abortKind}`, fake2, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 60_000 });

        let warm = managed1;
        let createdFresh = false;
        const invalidateWarmSession = vi.fn(async () => { warm = null; });
        const getOrCreate = vi.fn(async () => {
            if (!warm) { warm = managed2; createdFresh = true; }
            return warm;
        });

        const harness = makeRunTurnHarness({
            managerExtras: { getOrCreate, invalidateWarmSession },
        });
        // Spy trace on managed1 turn via runTurn wrapper on managed1 itself.
        const origRunTurn1 = managed1.runTurn.bind(managed1);
        managed1.runTurn = (prompt, opts) => origRunTurn1(prompt, { ...opts, trace: (m) => logs.push(m) });

        const p1 = harness.runTurn(`unsettled-${guardKind}-${abortKind}`);
        await vi.advanceTimersByTimeAsync(2_000 + ABORT_BOUND_MS + 1_000);
        const r1 = await p1;

        expect(r1.type).toBe("error");
        expect(invalidateWarmSession).toHaveBeenCalledTimes(1);
        expect(warm).toBeNull();
        expect(logs.some((l) => /abort()/.test(l) && /unsettled/i.test(l))).toBe(true);
        expect(vi.getTimerCount()).toBe(0);

        const p2 = harness.runTurn(`unsettled-${guardKind}-${abortKind}`, { prompt: "second prompt", turnIndex: 1 });
        await vi.advanceTimersByTimeAsync(200);
        const r2 = await p2;
        expect(createdFresh).toBe(true);
        expect(fake1.sent).toHaveLength(1); // Handle 1 NEVER received turn 2!
        expect(fake2.sent).toHaveLength(1); // Handle 2 actually ran turn 2!
        expect(r2.type).toBe("completed");
        expect(r2.content).toBe("FRESH_SESSION_TURN_2");
    });

    it("teardown logs name only commands still running at pre-abort (not earlier finished commands), omit confirmed-not-killed PIDs, and report partial PID kills", async () => {
        vi.useFakeTimers();
        const startedAt = Date.now();

        // 1. A and B seen at 5m inactivity check; A ends naturally before timeout; abort() clears B -> log names ONLY B, never A!
        const logs1 = [];
        const fake1 = new FakeCopilotSession();
        const state1 = {
            tasks: [
                { id: "finished-A", type: "shell", status: "running", attachmentMode: "attached", description: "already finished A", startedAt },
                { id: "live-B", type: "shell", status: "running", attachmentMode: "attached", description: "still running B", startedAt },
            ],
        };
        fake1.rpc = {
            tasks: {
                list: vi.fn(async () => ({ tasks: [...state1.tasks] })),
                cancel: vi.fn(async () => ({ cancelled: true })),
            },
        };
        fake1.abortImpl = () => { state1.tasks = []; };
        const m1 = new ManagedSession("abort-only-live-B", fake1, { turnInactivityTimeoutMs: 2_000, turnTimeoutMs: 3_500 });
        const t1 = m1.runTurn("go", { trace: (m) => logs1.push(m) });
        // 2.5s: first inactivity check sees both A and B; no second check occurs before the 3.5s cap.
        await vi.advanceTimersByTimeAsync(2_500);
        expect(logs1.some((l) => l.includes("finished-A") && l.includes("live-B"))).toBe(true);
        // A finishes naturally right before the 3.5s cap (no refresh before timeout).
        state1.tasks = state1.tasks.filter((t) => t.id !== "finished-A");
        await vi.advanceTimersByTimeAsync(1_500);
        expect((await t1).type).toBe("error");
        const endedLine1 = logs1.find((l) => /ended .* background task/.test(l));
        expect(endedLine1).toBeTruthy();
        expect(endedLine1).toContain("live-B");
        expect(endedLine1).toContain("still running B");
        expect(endedLine1).not.toContain("finished-A");

        // 2. PID fallback: PID 9101 exited on its own (confirmed=true, killed=false -> omitted); PID 9102/9103 partial kill -> logged with partial.
        const logs2 = [];
        const host = fakeProcessHost({ now: () => Date.now() });
        host.add({ pid: 9101, ppid: 1, pgid: 9101, start: startedAt });
        host.add({ pid: 9102, ppid: 1, pgid: 9102, start: startedAt });
        host.add({ pid: 9103, ppid: 9102, pgid: 9102, start: startedAt + 1 });
        let listedOnce = false;
        const fake2 = new FakeCopilotSession();
        fake2.rpc = {
            tasks: {
                list: vi.fn(() => {
                    if (listedOnce) return new Promise(() => {});
                    listedOnce = true;
                    return Promise.resolve({
                        tasks: [
                            { id: "gone-sh", type: "shell", status: "running", pid: 9101, description: "already gone", startedAt },
                            { id: "partial-sh", type: "shell", status: "running", pid: 9102, description: "stubborn child", startedAt },
                        ],
                    });
                }),
                cancel: vi.fn(),
            },
        };
        const m2 = new ManagedSession("fallback-evidence", fake2, { turnInactivityTimeoutMs: 2_000 });
        m2.processHost = host;
        m2.bindRuntimeWatch({ bound: true, exit: () => null, onExit: () => () => {} });
        fake2.emit("session.background_tasks_changed", { data: {} });
        await vi.advanceTimersByTimeAsync(10);
        host.table.delete(9101);
        const origKill = host.kill.bind(host);
        host.kill = (target, sig) => {
            if (Math.abs(target) === 9103) { const err = new Error("EPERM"); err.code = "EPERM"; throw err; }
            return origKill(target, sig);
        };
        const t2 = m2.runTurn("go", { trace: (m) => logs2.push(m) });
        await vi.advanceTimersByTimeAsync(2_000 + PROBE_BOUND_MS + 16_000);
        expect((await t2).type).toBe("error");
        const endedLine2 = logs2.find((l) => /ended .* background task/.test(l));
        expect(endedLine2).toBeTruthy();
        expect(endedLine2).toContain("partial-sh");
        expect(endedLine2).toContain("stubborn child");
        expect(endedLine2).toContain("partial");
        expect(endedLine2).not.toContain("gone-sh");
    });

    it("evicts unsettled warm handle even when native cleanup throws after a hung abort, preserving the cleanup error (R3-1)", async () => {
        vi.useFakeTimers();
        const fake1 = new FakeCopilotSession();
        fake1.abortImpl = () => new Promise(() => {});
        let listCalls = 0;
        fake1.rpc.tasks.list = vi.fn(() => {
            listCalls += 1;
            // Initial native-subagent pre-run cleanup succeeds; later guard/post-run lists hang.
            if (listCalls <= 2) return Promise.resolve({ tasks: [] });
            return new Promise(() => {});
        });
        const managed1 = new ManagedSession("native-throw-evict", fake1, {
            nativeSubagents: "sync",
            nativeFeatureAllowed: () => true,
            turnInactivityTimeoutMs: 0,
            turnTimeoutMs: 2_000,
        });
        const fake2 = new FakeCopilotSession();
        fake2.onSend = () => {
            queueMicrotask(() => { fake2.emit("assistant.message", { content: "FRESH_AFTER_NATIVE_THROW" }); fake2.emit("session.idle", {}); });
            return "msg-2";
        };
        const managed2 = new ManagedSession("native-throw-evict", fake2, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 60_000 });

        let warm = managed1;
        const invalidateWarmSession = vi.fn(async () => { warm = null; });
        const getOrCreate = vi.fn(async () => (warm ?? (warm = managed2)));
        const harness = makeRunTurnHarness({ managerExtras: { getOrCreate, invalidateWarmSession } });

        const p1 = harness.runTurn("native-throw-evict");
        // Keep the rejection handled while advancing timers through timeout + abort bound + teardown + settleNativeSubagents timeout.
        let caughtErr = null;
        const p1Handled = p1.catch((e) => { caughtErr = e; });
        await vi.advanceTimersByTimeAsync(2_000 + ABORT_BOUND_MS + 16_000 + 35_000);
        await p1Handled;
        expect(caughtErr).toBeTruthy();
        expect(String(caughtErr.message)).toContain("Native subagent cleanup");
        expect(invalidateWarmSession).toHaveBeenCalledTimes(1);
        expect(warm).toBeNull();

        const p2 = harness.runTurn("native-throw-evict", { prompt: "turn 2", turnIndex: 1 });
        await vi.advanceTimersByTimeAsync(200);
        const r2 = await p2;
        expect(fake1.sent).toHaveLength(1);
        expect(fake2.sent).toHaveLength(1);
        expect(r2.type).toBe("completed");
        expect(r2.content).toBe("FRESH_AFTER_NATIVE_THROW");
    });

    it("marks run unsettled and evicts handle if turn limit expires while a reminder send is still in flight, even if abort emits idle (R3-2)", async () => {
        vi.useFakeTimers();
        const reminderGate = deferred();
        const fake1 = new FakeCopilotSession();
        fake1.rpc = taskRpcFake([{ id: "sh-r3", type: "shell", status: "running", attachmentMode: "attached", description: "slow", startedAt: new Date().toISOString() }]).rpc;
        fake1.onSend = (msg) => {
            if (msg?.mode === "immediate") return reminderGate.promise;
            fake1.emit("assistant.turn_start", {});
            fake1.emit("assistant.message", { content: "Done." });
            fake1.emit("assistant.turn_end", {});
            fake1.emit("assistant.idle", {});
            return "init-1";
        };
        fake1.abortImpl = () => {
            fake1.aborted = true;
            // abort() resolves and emits session.idle BEFORE reminderGate resolves or confirms!
            fake1.emit("session.idle", {});
        };
        const managed1 = new ManagedSession("rem-inflight-evict", fake1, {
            turnInactivityTimeoutMs: 0,
            turnTimeoutMs: REMINDER_MS + 1_000,
        });
        const fake2 = new FakeCopilotSession();
        fake2.onSend = () => {
            queueMicrotask(() => { fake2.emit("assistant.message", { content: "FRESH_AFTER_REMINDER_ABORT" }); fake2.emit("session.idle", {}); });
            return "msg-2";
        };
        const managed2 = new ManagedSession("rem-inflight-evict", fake2, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 60_000 });

        let warm = managed1;
        const invalidateWarmSession = vi.fn(async () => { warm = null; });
        const getOrCreate = vi.fn(async () => (warm ?? (warm = managed2)));
        const harness = makeRunTurnHarness({ managerExtras: { getOrCreate, invalidateWarmSession } });

        const p1 = harness.runTurn("rem-inflight-evict");
        await vi.advanceTimersByTimeAsync(REMINDER_MS + 3_000);
        const r1 = await p1;
        expect(r1.type).toBe("error");
        expect(invalidateWarmSession).toHaveBeenCalledTimes(1);
        expect(warm).toBeNull();

        const p2 = harness.runTurn("rem-inflight-evict", { prompt: "turn 2", turnIndex: 1 });
        await vi.advanceTimersByTimeAsync(200);
        const r2 = await p2;
        expect(fake2.sent).toHaveLength(1);
        expect(r2.type).toBe("completed");
        expect(r2.content).toBe("FRESH_AFTER_REMINDER_ABORT");
    });

    it("preserves abort-ended command names recorded on first cancel listing even when a later cancel listing hangs (R3-3)", async () => {
        vi.useFakeTimers();
        const startedAt = Date.now();
        const logs = [];
        const fake = new FakeCopilotSession();
        let listCount = 0;
        fake.rpc = {
            tasks: {
                list: vi.fn(() => {
                    listCount += 1;
                    // Call 1: pre-abort probe sees A and B.
                    if (listCount === 1) {
                        return Promise.resolve({
                            tasks: [
                                { id: "ended-by-abort-A", type: "shell", status: "running", attachmentMode: "attached", description: "job A", startedAt },
                                { id: "lingering-B", type: "shell", status: "running", attachmentMode: "attached", description: "job B", startedAt },
                            ],
                        });
                    }
                    // Call 2 (first cancel listing): abort ended A, only B remains.
                    if (listCount === 2) {
                        return Promise.resolve({
                            tasks: [{ id: "lingering-B", type: "shell", status: "running", attachmentMode: "attached", description: "job B", startedAt }],
                        });
                    }
                    // Call 3 (round 2 listing): hangs until deadline!
                    return new Promise(() => {});
                }),
                cancel: vi.fn(async () => ({ cancelled: false })),
            },
        };
        const m = new ManagedSession("partial-cancel-keeps-A", fake, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 2_000 });
        const t = m.runTurn("go", { trace: (msg) => logs.push(msg) });
        await vi.advanceTimersByTimeAsync(2_000 + 20_000);
        expect((await t).type).toBe("error");
        const endedLine = logs.find((l) => /ended .* background task/.test(l));
        expect(endedLine).toBeTruthy();
        expect(endedLine).toContain("ended-by-abort-A");
        expect(endedLine).toContain("job A");
    });

    it("consumes cancelTaskHooks synchronously at entry so a concurrent scoped cancel cannot borrow them (R4-2)", async () => {
        vi.useFakeTimers();
        const t0 = Date.now();
        const logs = [];
        const guardFirstList = deferred();
        let listCalls = 0;
        let scopedDone = false;
        const fake = new FakeCopilotSession();
        fake.rpc = {
            tasks: {
                list: vi.fn(() => {
                    listCalls += 1;
                    // Call 1: guard pre-abort probe sees A (old), B (new), and C (ended by abort).
                    if (listCalls === 1) {
                        return Promise.resolve({
                            tasks: [
                                { id: "keep-A", type: "shell", status: "running", attachmentMode: "attached", description: "older job A", startedAt: t0 },
                                { id: "scoped-B", type: "shell", status: "running", attachmentMode: "attached", description: "scoped job B", startedAt: t0 + 10_000 },
                                { id: "aborted-C", type: "shell", status: "running", attachmentMode: "attached", description: "aborted job C", startedAt: t0 },
                            ],
                        });
                    }
                    // Call 2: guard's own first cancel listing (held while a concurrent scoped cancel runs).
                    if (listCalls === 2) return guardFirstList.promise;
                    // Call 3: concurrent scoped cancel (e.g. Stop with startedWithin) lists A and B, filtering to B only.
                    if (listCalls === 3) {
                        return Promise.resolve({
                            tasks: [
                                { id: "keep-A", type: "shell", status: "running", attachmentMode: "attached", description: "older job A", startedAt: t0 },
                                { id: "scoped-B", type: "shell", status: "running", attachmentMode: "attached", description: "scoped job B", startedAt: t0 + 10_000 },
                            ],
                        });
                    }
                    // Call 4: concurrent scoped cancel confirms B is gone.
                    if (listCalls === 4) {
                        return Promise.resolve({
                            tasks: [{ id: "keep-A", type: "shell", status: "running", attachmentMode: "attached", description: "older job A", startedAt: t0 }],
                        });
                    }
                    // Call 5+: guard round 2 hangs so only guard's own first list (not the scoped call!) determines abort-ended tasks.
                    return new Promise(() => {});
                }),
                cancel: vi.fn(async ({ id }) => ({ cancelled: id === "scoped-B" && !scopedDone })),
            },
        };
        const m = new ManagedSession("hooks-not-borrowed", fake, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 2_000 });
        const turnPromise = m.runTurn("go", { trace: (msg) => logs.push(msg) });

        // Advance past turn timeout so guard enters cancelBackgroundTasks and awaits guardFirstList (call 2).
        await vi.advanceTimersByTimeAsync(2_100);
        expect(listCalls).toBe(2);

        // Concurrent scoped cancel (like Stop with startedWithin) runs while guardFirstList is still pending.
        const scopedCancelled = await m.cancelBackgroundTasks({ startedWithin: { since: t0 + 5_000, until: t0 + 20_000 }, rounds: 2 });
        expect(scopedCancelled).toBe(1);
        scopedDone = true;

        // Now resolve guard's own first listing: C was ended by abort, while A and B were still in the guard's snapshot (cancel returns false for A, scoped cancel already ran on B).
        guardFirstList.resolve({
            tasks: [
                { id: "keep-A", type: "shell", status: "running", attachmentMode: "attached", description: "older job A", startedAt: t0 },
                { id: "scoped-B", type: "shell", status: "running", attachmentMode: "attached", description: "scoped job B", startedAt: t0 + 10_000 },
            ],
        });
        await vi.advanceTimersByTimeAsync(20_000);
        expect((await turnPromise).type).toBe("error");

        const endedLine = logs.find((l) => /ended .* background task/.test(l));
        expect(endedLine).toBeTruthy();
        // Guard logged C (genuinely ended by abort), and did NOT falsely log A (filtered out by concurrent scoped cancel) or B (cancelled by scoped call)!
        expect(endedLine).toContain("aborted-C");
        expect(endedLine).not.toContain("keep-A");
        expect(endedLine).not.toContain("scoped-B");
    });
});
