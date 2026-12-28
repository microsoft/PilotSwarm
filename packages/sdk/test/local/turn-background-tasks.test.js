import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedSession, TURN_INACTIVITY_ERROR_MARKER } from "../../src/managed-session.ts";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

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

function makeToolHarness({ tasks = [], listImpl, config = { signalsTurn: true, workspaceTools: true }, controlToolBridge, onEvent, trace } = {}) {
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

    it("refuses wait while a native agent task has status running", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-28T10:02:00.000Z"));
        const h = makeToolHarness({
            tasks: [{
                id: "agent-2",
                type: "agent",
                status: "running",
                description: "search repo",
                startedAt: "2026-12-28T10:00:00.000Z",
            }],
        });

        const result = await h.call("wait", { seconds: 60, reason: "check later" });
        expect(result).toMatchObject({ resultType: "failure" });
        expect(result.error).toContain("agent-2");
        expect(result.error).toContain("search repo");
        expect(h.state.pendingActions).toEqual([]);
    });

    it("accepts wait when only a detached shell or an idle finished native task exists", async () => {
        const h = makeToolHarness({
            tasks: [
                { id: "srv-1", type: "shell", status: "running", attachmentMode: "detached", description: "dev server", startedAt: new Date().toISOString() },
                { id: "ag-idle", type: "agent", status: "idle", description: "finished explorer", startedAt: new Date().toISOString() },
            ],
        });

        const result = await h.call("wait_on_worker", { seconds: 60, reason: "server running" });
        expect(typeof result).toBe("string");
        expect(result).toContain("wait_on_worker acknowledged");
        expect(h.state.pendingActions).toHaveLength(1);
        expect(h.state.pendingActions[0]).toMatchObject({ type: "wait", seconds: 60, preserveWorkerAffinity: true });
    });

    it("accepts wait and logs when rpc.tasks.list() does not answer within the probe bound", async () => {
        vi.useFakeTimers();
        const logs = [];
        const h = makeToolHarness({
            listImpl: () => new Promise(() => {}),
            trace: (msg) => logs.push(msg),
        });

        const callPromise = h.call("wait", { seconds: 60, reason: "probe hung" });
        await vi.advanceTimersByTimeAsync(5_100);
        const result = await callPromise;

        expect(typeof result).toBe("string");
        expect(result).toContain("wait acknowledged");
        expect(h.state.pendingActions).toHaveLength(1);
        expect(logs.some((line) => /wait/.test(line) && /probe|answer|timed out|5000ms/i.test(line))).toBe(true);
    });

    it("drops a stale stored wait when a new model step starts after assistant.idle, restoring tools and final completion", async () => {
        vi.useFakeTimers();
        const logs = [];
        const fake = new FakeCopilotSession();
        // Probe times out on step 1 so the wait is stored (testing second safety).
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
                // Background shell finishes later and starts a new step inside the same turn.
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
            controlToolBridge: {
                checkAgents: async () => "no active children",
            },
        });
        await vi.advanceTimersByTimeAsync(6_000);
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

        // 1. Inactivity check must NOT treat detached/idle as holding the turn open.
        const fake = new FakeCopilotSession();
        const { rpc } = taskRpcFake(detachedAndIdle);
        fake.rpc = rpc;
        const managed = new ManagedSession("detached-idle-inactivity", fake, {
            turnInactivityTimeoutMs: 3_000,
        });
        const turn = managed.runTurn("prompt");
        await vi.advanceTimersByTimeAsync(3_500);
        const result = await turn;
        expect(result.type).toBe("error");
        expect(result.message).toContain(TURN_INACTIVITY_ERROR_MARKER);

        // 2. WORKSPACE_BUSY still refuses set_session_workspace for detached/idle tasks.
        const h = makeToolHarness({
            tasks: detachedAndIdle,
            controlToolBridge: { checkWorkspace: vi.fn(async () => ({ ok: true, path: "/ws/new", extras: [] })) },
        });
        const wsResult = await h.call("set_session_workspace", { root: "home", folder: "next" });
        expect(wsResult).toContain("WORKSPACE_BUSY");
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
                // Model receives reminder and decides to leave command running.
                fake.emit("assistant.turn_start", {});
                fake.emit("assistant.message", { content: "Leaving it running." });
                fake.emit("assistant.turn_end", {});
                fake.emit("assistant.idle", {});
                return "rem-1";
            }
            // Initial turn: writes final text without calling any wait tool.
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

        // 5m and 10m: live-work log lines, no reminder yet, no kill.
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        expect(settled).toBe(false);
        expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(0);
        const liveLogsAt10m = logs.filter((l) => l.includes("sh-99") && l.includes("find / -name foo"));
        expect(liveLogsAt10m.length).toBeGreaterThanOrEqual(2);

        // 15m: ONE reminder sent naming the command; still no kill.
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(settled).toBe(false);
        const remindersAt16m = fake.sent.filter((m) => m.mode === "immediate");
        expect(remindersAt16m).toHaveLength(1);
        expect(remindersAt16m[0].prompt).toContain("sh-99");
        expect(remindersAt16m[0].prompt).toContain("find / -name foo");

        // 32m (another 16m after second assistant.idle): NO second reminder for the same command; still no kill.
        await vi.advanceTimersByTimeAsync(16 * 60_000);
        expect(settled).toBe(false);
        expect(fake.sent.filter((m) => m.mode === "immediate")).toHaveLength(1);

        // 35m: hits turnTimeoutMs; cancels command and logs ended command name/id.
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

        // At 20m, the long build finishes on its own.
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

    it("bounds abort() after both inactivity and turn-timeout guards when abort() hangs", async () => {
        vi.useFakeTimers();
        for (const mode of ["inactivity", "timeout"]) {
            const logs = [];
            const fake = new FakeCopilotSession();
            fake.abortImpl = () => new Promise(() => {}); // hangs forever
            const { rpc, cancel } = taskRpcFake(mode === "timeout" ? [{
                id: `hung-${mode}`,
                type: "shell",
                status: "running",
                attachmentMode: "attached",
                description: `job-${mode}`,
                startedAt: new Date().toISOString(),
            }] : []);
            fake.rpc = rpc;
            const managed = new ManagedSession(`bounded-abort-${mode}`, fake, {
                turnInactivityTimeoutMs: mode === "inactivity" ? 3_000 : 0,
                turnTimeoutMs: mode === "timeout" ? 3_000 : 60_000,
            });

            const turn = managed.runTurn("prompt", { trace: (msg) => logs.push(msg) });
            await vi.advanceTimersByTimeAsync(3_000 + 5_500 + 2_000);
            const result = await turn;

            expect(result.type).toBe("error");
            expect(logs.some((l) => /abort\(\)/.test(l))).toBe(true);
            if (mode === "timeout") {
                expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ id: `hung-${mode}` }));
                expect(logs.some((l) => l.includes(`hung-${mode}`) && l.includes(`job-${mode}`))).toBe(true);
            }
            expect(vi.getTimerCount()).toBe(0);
        }
    });
});
