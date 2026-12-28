import { afterEach, describe, expect, it, vi } from "vitest";
import {
    DEFAULT_BACKGROUND_TASK_REMINDER_MS,
    ManagedSession,
    TURN_INACTIVITY_ERROR_MARKER,
    TURN_LOSS_ABORT_TIMEOUT_MS,
    WAIT_TASK_PROBE_TIMEOUT_MS,
} from "../../src/managed-session.ts";
import { LiveTurnControl } from "../../src/turn-control.ts";
import { fakeProcessHost } from "../helpers/fake-process-host.mjs";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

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

    registerTools(tools) {
        this.tools = tools;
    }

    emit(eventType, payload = {}) {
        const data = payload?.data ?? payload;
        for (const handler of [...this.catchAllHandlers]) {
            handler({ type: eventType, data });
        }
        for (const handler of [...(this.listeners.get(eventType) ?? [])]) {
            handler({ type: eventType, data });
        }
    }

    async send(msg) {
        this.sent.push(msg);
        return await this.onSend(msg);
    }

    abort() {
        return this.abortImpl();
    }
}

function makeToolHarness({ tasks = [], listImpl, config = { signalsTurn: true, workspaceTools: true }, controlToolBridge, onEvent, trace, mayStillSend } = {}) {
    const fake = new FakeCopilotSession();
    fake.rpc.tasks.list = vi.fn(listImpl ?? (async () => ({ tasks })));
    const managed = new ManagedSession("bg-task-tool-test", fake, config);
    const state = {
        session: fake,
        pendingActions: [],
        queuedActions: [],
        subAgents: [],
        waitThreshold: 0,
    };
    const handlers = managed.buildToolHandlers(state, {
        ...(controlToolBridge !== undefined ? { controlToolBridge } : {}),
        ...(onEvent !== undefined ? { onEvent } : {}),
        ...(trace !== undefined ? { trace } : {}),
        ...(mayStillSend !== undefined ? { mayStillSend } : {}),
    });
    return {
        fake,
        managed,
        state,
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

describe("issues #467 & #625: background task wait guards, stale wait drop, row state, and reminder (fake timers)", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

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
            tasks: [{
                id: "shell-7",
                type: "shell",
                status: "running",
                attachmentMode: "attached",
                description: "long build",
                startedAt: "2026-12-28T10:00:00.000Z",
            }],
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

        // Attached shell exits; detached server and idle agent entry remain.
        listState.tasks = listState.tasks.filter((t) => t.id !== "att-1");
        const accepted = await h.call("wait_on_worker", { seconds: 60, reason: "server running" });
        expect(typeof accepted).toBe("string");
        expect(accepted).toContain("wait_on_worker acknowledged");
        expect(h.state.pendingActions).toHaveLength(1);
        expect(h.state.pendingActions[0]).toMatchObject({ type: "wait", seconds: 60, preserveWorkerAffinity: true });
    });

    it("rechecks turn boundary and Stop synchronously after async task probe and resolveWaitForAgents (no double terminal action or late start event)", async () => {
        // 1. Overlapping parallel wait(60) + ask_user with held probes: only the first wins.
        const probe1 = deferred();
        const probe2 = deferred();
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
        expect(rAsk).toContain("ask_user was not executed");
        expect(h1.state.pendingActions).toHaveLength(1);
        expect(h1.state.pendingActions[0].type).toBe("wait");
        expect(events.map((e) => e.eventType)).toEqual(["session.wait_started"]);

        // 2. Stop arrives while wait probe is held: refused cleanly with no start event or pending action.
        const heldProbe = deferred();
        const stopEvents = [];
        let maySend = true;
        const h2 = makeToolHarness({
            listImpl: () => heldProbe.promise,
            onEvent: (e) => stopEvents.push(e),
            mayStillSend: () => maySend,
        });
        const pWaitStop = h2.call("wait", { seconds: 60, reason: "stopped mid-probe" });
        maySend = false;
        heldProbe.resolve({ tasks: [] });
        const rWaitStop = await pWaitStop;
        expect(rWaitStop).toContain("wait was not executed");
        expect(h2.state.pendingActions).toEqual([]);
        expect(stopEvents).toEqual([]);

        // 3. Another terminal boundary stored while resolveWaitForAgents is awaited: wait_for_agents is blocked after await.
        const resolveGate = deferred();
        const h3 = makeToolHarness({
            tasks: [],
            controlToolBridge: { resolveWaitForAgents: () => resolveGate.promise },
        });
        const pAgents = h3.call("wait_for_agents", { agent_ids: ["c1"] });
        await Promise.resolve();
        await Promise.resolve();
        h3.state.pendingActions.push({ type: "wait", seconds: 30, reason: "raced" });
        resolveGate.resolve(["c1"]);
        const rAgents = await pAgents;
        expect(rAgents).toContain("wait_for_agents was not executed");
        expect(h3.state.pendingActions).toHaveLength(1);
    });

    it("accepts wait and logs when rpc.tasks.list() does not answer within the probe bound", async () => {
        vi.useFakeTimers();
        const logs = [];
        const h = makeToolHarness({
            listImpl: () => new Promise(() => {}),
            trace: (msg) => logs.push(msg),
        });

        const callPromise = h.call("wait", { seconds: 60, reason: "probe hung" });
        await vi.advanceTimersByTimeAsync(WAIT_TASK_PROBE_TIMEOUT_MS + 100);
        const result = await callPromise;

        expect(typeof result).toBe("string");
        expect(result).toContain("wait acknowledged");
        expect(h.state.pendingActions).toHaveLength(1);
        expect(logs.some((line) => /wait/.test(line) && /5000ms/.test(line))).toBe(true);
    });

    it("drops a stale stored wait when a new model step starts after assistant.idle, restoring tools and final completion", async () => {
        vi.useFakeTimers();
        const logs = [];
        const fake = new FakeCopilotSession();
        fake.rpc.tasks.list = vi.fn(() => new Promise(() => {}));
        const managed = new ManagedSession("stale-wait-drop", fake, {
            waitThreshold: 0,
            turnInactivityTimeoutMs: 0,
            turnTimeoutMs: 60_000,
        });

        let checkAgentsResult;
        fake.onSend = () => {
            void (async () => {
                fake.emit("assistant.turn_start", {});
                const waitTool = fake.tools.find((t) => t.name === "wait");
                const ack = await waitTool.handler({ seconds: 60, reason: "stale" });
                expect(ack).toContain("wait acknowledged");
                fake.emit("assistant.message", { content: "Pausing briefly." });
                fake.emit("assistant.turn_end", {});
                fake.emit("assistant.idle", {});
                fake.emit("assistant.turn_start", {});
                const checkAgents = fake.tools.find((t) => t.name === "check_agents");
                checkAgentsResult = await checkAgents.handler({});
                fake.emit("assistant.message", { content: "FINAL_ANSWER_AFTER_DROP" });
                fake.emit("assistant.turn_end", {});
                fake.emit("assistant.idle", {});
                fake.emit("session.idle", {});
            })();
        };

        const turnPromise = managed.runTurn("run build", {
            trace: (msg) => logs.push(msg),
            controlToolBridge: { checkAgents: async () => "no active children" },
        });
        await vi.advanceTimersByTimeAsync(WAIT_TASK_PROBE_TIMEOUT_MS + 1_000);
        const result = await turnPromise;

        expect(checkAgentsResult).toBe("no active children");
        expect(result.type).toBe("completed");
        expect(result.content).toBe("FINAL_ANSWER_AFTER_DROP");
        expect(logs.some((line) => /dropped stale/i.test(line) && /wait/.test(line))).toBe(true);
    });

    it("keeps the CMS session row running during the turn on wait_started and input_required_started, updating only at turn end", async () => {
        const updateSession = vi.fn(async () => {});
        const completeTurnWriteback = vi.fn(async () => false);
        let sawMidTurnWaiting = false;

        const harness = makeRunTurnHarness({
            catalogExtras: { updateSession, completeTurnWriteback },
            turn: async (opts) => {
                opts.onEvent?.({
                    eventType: "session.wait_started",
                    data: { seconds: 60, reason: "pause", preserveWorkerAffinity: true },
                });
                opts.onEvent?.({
                    eventType: "session.input_required_started",
                    data: { question: "Proceed?" },
                });
                await new Promise((r) => setTimeout(r, 20));
                sawMidTurnWaiting = updateSession.mock.calls.some(
                    ([, patch]) => patch?.state === "waiting" || patch?.state === "input_required",
                );
                return { type: "wait", seconds: 60, reason: "pause", preserveWorkerAffinity: true, events: [] };
            },
        });

        const result = await harness.runTurn("row-state-session");
        expect(result.type).toBe("wait");
        expect(sawMidTurnWaiting).toBe(false);
        expect(completeTurnWriteback).toHaveBeenCalledWith(expect.objectContaining({
            sessionId: "row-state-session",
            state: "waiting",
            waitReason: "pause",
        }));
    });

    it("inactivity check ignores detached shells and idle agent entries, while WORKSPACE_BUSY still counts them", async () => {
        vi.useFakeTimers();
        const detachedAndIdle = [
            { id: "d1", type: "shell", status: "running", attachmentMode: "detached", description: "bg server" },
            { id: "a1", type: "agent", status: "idle", description: "done subagent" },
        ];

        const fake = new FakeCopilotSession();
        const { rpc } = taskRpcFake(detachedAndIdle);
        fake.rpc = rpc;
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
        const wsResult = await h.call("set_session_workspace", { root: "home", folder: "next" });
        expect(wsResult).toContain("WORKSPACE_BUSY");
    });

    it.each([false, true])("reminder confirmation requires a later session.idle for send->idle->confirm and idle->confirm->send (withTurnControl=%s)", async (withTurnControl) => {
        vi.useFakeTimers();
        for (const order of ["send-idle-confirm", "idle-confirm-send"]) {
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

            const managed = new ManagedSession(`rem-confirm-${order}-${withTurnControl}`, fake, {
                turnInactivityTimeoutMs: 0,
                turnTimeoutMs: 60 * 60_000,
            });
            let turnControl;
            if (withTurnControl) {
                const live = new LiveTurnControl({
                    sessionId: "s", turn: 1, start: 0,
                    abort: async () => {}, record: async () => {},
                });
                turnControl = {
                    attach: (port) => live.attach(port),
                    heldStop: () => live.heldStop(),
                    gateOpened: () => live.gateOpened(),
                    detach: () => live.detach(),
                };
            }

            let settled = false;
            const turn = managed.runTurn("start", { ...(turnControl ? { turnControl } : {}) });
            void turn.then(() => { settled = true; });

            await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_TASK_REMINDER_MS + 10);
            expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(1);

            if (order === "send-idle-confirm") {
                // send already resolved ("rem-msg-1"), now first session.idle arrives BEFORE user.message confirmation.
                fake.emit("session.idle", {});
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                // Now confirmation arrives after first idle: must still wait for a later session.idle!
                fake.emit("user.message", { messageId: "rem-msg-1" });
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                fake.emit("assistant.message", { content: "AFTER_REMINDER" });
                fake.emit("session.idle", {});
            } else {
                // First session.idle arrives while send() is still in flight, then user.message confirmation, then send() resolves!
                fake.emit("session.idle", {});
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                fake.emit("user.message", { messageId: "rem-msg-2" });
                sendGate.resolve("rem-msg-2");
                await vi.advanceTimersByTimeAsync(10);
                expect(settled).toBe(false);
                fake.emit("assistant.message", { content: "AFTER_REMINDER" });
                fake.emit("session.idle", {});
            }

            const result = await turn;
            expect(settled).toBe(true);
            expect(result.type).toBe("completed");
            expect(result.content).toBe("AFTER_REMINDER");
        }
    });

    it("invalidates pending reminder on guard expiry (while abort hangs) and across new idle generations during a held probe", async () => {
        vi.useFakeTimers();

        // 1. Guard (turnTimeoutMs) fires right before the 15m reminder while abort() hangs: reminder must NOT send during teardown!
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
        const m1 = new ManagedSession("rem-guard-race", fake1, {
            turnInactivityTimeoutMs: 0,
            turnTimeoutMs: DEFAULT_BACKGROUND_TASK_REMINDER_MS - 1_000,
        });
        const t1 = m1.runTurn("work");
        await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_TASK_REMINDER_MS + TURN_LOSS_ABORT_TIMEOUT_MS + 2_000);
        const r1 = await t1;
        expect(r1.type).toBe("error");
        expect(fake1.sent.filter((m) => m.mode === "immediate")).toHaveLength(0);

        // 2. Step changes (assistant.turn_start + assistant.idle) while reminder's probe is in flight: stale gen-1 probe must NOT immediately remind gen-2!
        const probeGen1 = deferred();
        let calls = 0;
        const fake2 = new FakeCopilotSession();
        fake2.rpc.tasks.list = vi.fn(() => {
            calls += 1;
            if (calls === 1) return probeGen1.promise;
            return Promise.resolve({ tasks: [{ id: "sh-gen", type: "shell", status: "running", attachmentMode: "attached", description: "gen-job", startedAt: new Date().toISOString() }] });
        });
        fake2.onSend = () => {
            fake2.emit("assistant.turn_start", {});
            fake2.emit("assistant.message", { content: "Step 1." });
            fake2.emit("assistant.turn_end", {});
            fake2.emit("assistant.idle", {});
            return "init";
        };
        const m2 = new ManagedSession("rem-gen-race", fake2, {
            turnInactivityTimeoutMs: 0,
            turnTimeoutMs: 60 * 60_000,
        });
        const t2 = m2.runTurn("work");
        await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_TASK_REMINDER_MS + 10);
        expect(calls).toBe(1);
        // New step runs and goes idle while gen-1 probe is still pending.
        fake2.emit("assistant.turn_start", {});
        fake2.emit("assistant.message", { content: "Step 2." });
        fake2.emit("assistant.turn_end", {});
        fake2.emit("assistant.idle", {});
        // Now gen-1 probe resolves: MUST be ignored because generation changed!
        probeGen1.resolve({ tasks: [{ id: "sh-gen", type: "shell", status: "running", attachmentMode: "attached", description: "gen-job", startedAt: new Date().toISOString() }] });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fake2.sent.filter((m) => m.mode === "immediate")).toHaveLength(0);
        // Clean finish.
        fake2.emit("session.idle", {});
        expect((await t2).type).toBe("completed");
    });

    it("forgotten command without wait: logs each inactivity check, reminds once at 15m, never auto-kills, ends at turn limit naming command", async () => {
        vi.useFakeTimers();
        const startedAt = new Date("2026-12-28T10:00:00.000Z");
        vi.setSystemTime(startedAt);
        const logs = [];
        const fake = new FakeCopilotSession();
        const { rpc, cancel } = taskRpcFake([{
            id: "sh-99",
            type: "shell",
            status: "running",
            attachmentMode: "attached",
            description: "find / -name foo",
            startedAt: startedAt.toISOString(),
        }]);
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
        const managed = new ManagedSession("forgotten-cmd", fake, {
            turnInactivityTimeoutMs: 5 * 60_000,
            turnTimeoutMs: 35 * 60_000,
        });

        let settled = false;
        const turn = managed.runTurn("do work", { trace: (msg) => logs.push(msg) });
        void turn.then(() => { settled = true; });

        await vi.advanceTimersByTimeAsync(11 * 60_000);
        expect(settled).toBe(false);
        expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(0);
        expect(logs.filter((l) => l.includes("sh-99") && l.includes("find / -name foo")).length).toBeGreaterThanOrEqual(2);

        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(settled).toBe(false);
        const reminders = fake.sent.filter((m) => m.mode === "immediate");
        expect(reminders).toHaveLength(1);
        expect(reminders[0].prompt).toContain("sh-99");
        expect(reminders[0].prompt).toContain("find / -name foo");

        await vi.advanceTimersByTimeAsync(16 * 60_000);
        expect(settled).toBe(false);
        expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(1);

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
        const { rpc, state } = taskRpcFake([{
            id: "build-4",
            type: "shell",
            status: "running",
            attachmentMode: "attached",
            description: "cargo build --release",
            startedAt: startedAt.toISOString(),
        }]);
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
        const managed = new ManagedSession("long-cmd-finishes", fake, {
            turnInactivityTimeoutMs: 5 * 60_000,
            turnTimeoutMs: 30 * 60_000,
        });

        const turn = managed.runTurn("build release");
        await vi.advanceTimersByTimeAsync(16 * 60_000);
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

    it("bounds hung and rejected abort(), marks run unsettled, and drops the warm session before a subsequent turn", async () => {
        vi.useFakeTimers();
        for (const kind of ["hung", "rejected"]) {
            const logs = [];
            const fake = new FakeCopilotSession();
            fake.abortImpl = kind === "hung"
                ? () => new Promise(() => {})
                : () => Promise.reject(new Error("abort rpc failed"));
            fake.rpc = taskRpcFake([]).rpc;
            const managed = new ManagedSession(`unsettled-${kind}`, fake, {
                turnInactivityTimeoutMs: 0,
                turnTimeoutMs: 2_000,
            });
            const invalidateWarmSession = vi.fn(async () => {});
            let callIndex = 0;
            const harness = makeRunTurnHarness({
                sessionExtras: { takeUnsettledRun: () => managed.takeUnsettledRun() },
                managerExtras: { invalidateWarmSession },
                turn: (opts) => {
                    callIndex += 1;
                    if (callIndex === 1) return managed.runTurn("turn 1", { ...opts, trace: (m) => logs.push(m) });
                    return Promise.resolve({ type: "completed", content: "TURN_2_FRESH_OK", events: [] });
                },
            });

            const p1 = harness.runTurn(`unsettled-${kind}`);
            await vi.advanceTimersByTimeAsync(2_000 + TURN_LOSS_ABORT_TIMEOUT_MS + 1_000);
            const r1 = await p1;

            expect(r1.type).toBe("error");
            expect(invalidateWarmSession).toHaveBeenCalledTimes(1);
            expect(logs.some((l) => /abort()/.test(l) && /unsettled/i.test(l))).toBe(true);
            expect(vi.getTimerCount()).toBe(0);
            const p2 = harness.runTurn(`unsettled-${kind}`, { turnIndex: 1 });
            await vi.advanceTimersByTimeAsync(200);
            const r2 = await p2;
            expect(r2.type).toBe("completed");
            expect(r2.content).toBe("TURN_2_FRESH_OK");
        }
    });

    it("teardown logs name tasks removed by abort(), omit confirmed-but-not-killed PIDs, and report partial PID kills", async () => {
        vi.useFakeTimers();
        const startedAt = Date.now();

        // 1. abort() itself clears the task before cancelBackgroundTasks lists: pre-abort snapshot still names it!
        const logs1 = [];
        const fake1 = new FakeCopilotSession();
        const state1 = {
            tasks: [{ id: "abort-cleared-1", type: "shell", status: "running", attachmentMode: "attached", description: "aborted job", startedAt }],
        };
        fake1.rpc = {
            tasks: {
                list: vi.fn(async () => ({ tasks: [...state1.tasks] })),
                cancel: vi.fn(async () => ({ cancelled: true })),
            },
        };
        fake1.abortImpl = () => { state1.tasks = []; };
        const m1 = new ManagedSession("abort-clears-row", fake1, { turnInactivityTimeoutMs: 0, turnTimeoutMs: 2_000 });
        const t1 = m1.runTurn("go", { trace: (m) => logs1.push(m) });
        await vi.advanceTimersByTimeAsync(3_000);
        expect((await t1).type).toBe("error");
        expect(logs1.some((l) => /ended 1 background task/.test(l) && l.includes("abort-cleared-1") && l.includes("aborted job"))).toBe(true);

        // 2. PID fallback: PID 9101 already exited before kill (confirmed=true, killed=false -> NOT logged);
        //    PID 9102 refuses SIGKILL (signal throws EPERM on child or stays alive -> partial kill logged!).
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
        expect(m2.listedShells()).toHaveLength(2);
        // PID 9101 exits on its own before teardown; PID 9103 denies signal (partial kill on 9102's tree).
        host.table.delete(9101);
        const origKill = host.kill.bind(host);
        host.kill = (target, sig) => {
            if (Math.abs(target) === 9103) {
                const err = new Error("EPERM");
                err.code = "EPERM";
                throw err;
            }
            return origKill(target, sig);
        };

        const t2 = m2.runTurn("go", { trace: (m) => logs2.push(m) });
        await vi.advanceTimersByTimeAsync(2_000 + 5_000 + 16_000);
        expect((await t2).type).toBe("error");
        const endedLine = logs2.find((l) => /ended .* background task/.test(l));
        expect(endedLine).toBeTruthy();
        expect(endedLine).toContain("partial-sh");
        expect(endedLine).toContain("stubborn child");
        expect(endedLine).toContain("partial");
        expect(endedLine).not.toContain("gone-sh");
    });
});
