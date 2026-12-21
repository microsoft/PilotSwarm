import { afterEach, describe, expect, it, vi } from "vitest";
import {
    DEFAULT_TURN_INACTIVITY_TIMEOUT_MS,
    DEFAULT_TURN_TIMEOUT_MS,
    ManagedSession,
    TURN_INACTIVITY_ERROR_MARKER,
} from "../../src/managed-session.ts";
import { isCopilotConnectionClosedError } from "../../src/orchestration/utils.ts";
import { fakeProcessHost } from "../helpers/fake-process-host.mjs";

// Regression shape for the 2026-07-12 waldemort-chk facts-manager zombie turn:
// the Copilot CLI subprocess acked send() and then OOM-crashed. No event —
// including session.idle — ever arrived, runTurn awaited forever, and the
// durable runTurn activity stayed in-flight while the session's queue backed
// up. The turn must settle on its own instead.
class FakeCopilotSession {
    catchAllHandlers = [];
    listeners = new Map();
    aborted = false;
    /** Called by send(); default is "ack then total silence" (dead subprocess). */
    onSend = () => {};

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

    registerTools() {}

    emit(eventType, payload = {}) {
        for (const handler of this.catchAllHandlers) {
            handler({ type: eventType, data: payload.data ?? payload });
        }
        for (const handler of this.listeners.get(eventType) ?? []) {
            handler(payload);
        }
    }

    async send() {
        this.onSend();
    }

    abort() {
        this.aborted = true;
    }
}

describe("turn inactivity watchdog (zombie-turn regression)", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("settles a silent-after-ack turn as a retryable transport-loss error", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession(); // never emits anything
        const managed = new ManagedSession("zombie-turn", fake, {
            turnInactivityTimeoutMs: 5_000,
        });

        const turn = managed.runTurn("curate the intake backlog");
        await vi.advanceTimersByTimeAsync(5_100);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(result.message).toContain(TURN_INACTIVITY_ERROR_MARKER);
        // The settle message must ride the orchestration's existing
        // connection-closed recovery (release affinity, retry on a fresh
        // subprocess, bounded by lossy-handoff fallback). If this classifier
        // stops matching, the zombie-turn fix silently downgrades to generic
        // retry handling — fail loudly here instead.
        expect(isCopilotConnectionClosedError(result.message)).toBe(true);
        expect(fake.aborted).toBe(true);
    });

    it("does not fire while events keep flowing, even past the threshold", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession();
        // Emit a heartbeat event every 2s for 12s (4× the 3s threshold), then
        // complete normally — a slow-but-alive turn must not be killed.
        fake.onSend = () => {
            for (let ms = 2_000; ms <= 12_000; ms += 2_000) {
                setTimeout(() => fake.emit("tool.execution_partial_result", { data: {} }), ms);
            }
            setTimeout(() => {
                fake.emit("assistant.message", { data: { content: "Done." } });
                fake.emit("session.idle", { data: {} });
            }, 13_000);
        };
        const managed = new ManagedSession("alive-turn", fake, {
            turnInactivityTimeoutMs: 3_000,
        });

        const turn = managed.runTurn("long but healthy turn");
        await vi.advanceTimersByTimeAsync(14_000);
        const result = await turn;

        expect(result.type).toBe("completed");
        expect(fake.aborted).toBe(false);
    });

    it("is enabled by default (no config) and settles at the default threshold", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession(); // dead after ack
        const managed = new ManagedSession("default-config-zombie", fake, {});

        const turn = managed.runTurn("prompt");
        await vi.advanceTimersByTimeAsync(DEFAULT_TURN_INACTIVITY_TIMEOUT_MS + 100);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(isCopilotConnectionClosedError(result.message)).toBe(true);
    });

    it("explicit 0 disables the watchdog; the default wall-clock cap still settles the turn", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession(); // dead after ack
        const managed = new ManagedSession("wall-clock-only", fake, {
            turnInactivityTimeoutMs: 0,
        });

        const turn = managed.runTurn("prompt");
        // With the watchdog disabled, only the wall-clock cap can settle the
        // turn. Advance past both thresholds; the settle message must be the
        // cap's, not the watchdog's.
        await vi.advanceTimersByTimeAsync(DEFAULT_TURN_INACTIVITY_TIMEOUT_MS * 2);
        await vi.advanceTimersByTimeAsync(DEFAULT_TURN_TIMEOUT_MS);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(result.message).toContain("taking too long");
        expect(fake.aborted).toBe(true);
    });

    it("clears guard timers once a healthy turn completes", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession();
        fake.onSend = () => {
            queueMicrotask(() => {
                fake.emit("assistant.message", { data: { content: "Done." } });
                fake.emit("session.idle", { data: {} });
            });
        };
        const managed = new ManagedSession("fast-turn", fake, {});

        const result = await managed.runTurn("quick");
        expect(result.type).toBe("completed");
        // Both guards (wall-clock cap + inactivity watchdog) must be cleared in
        // the finally block — a settled turn leaves nothing armed that could
        // later fire and reject an unobserved promise.
        expect(vi.getTimerCount()).toBe(0);
    });
});

// ─── Issue 478 — quiet attached background shells ──────────────────────────
//
// A background shell running quietly (no stdout, no SDK events) past
// turnInactivityTimeoutMs must not be mistaken for a dead CLI subprocess.
// At the threshold the watchdog now probes rpc.tasks.list() (bounded) and
// re-arms while live work exists; a hung RPC, an exited runtime, or zero
// live tasks still fail the turn. And when a turn IS genuinely lost
// (watchdog or wall-clock cap), its background shells are cancelled for
// EVERY session — not only workspace sessions — so nothing survives into
// the retry, which may land on a different worker.

const RUNNING_AGENT_TASK = { id: "t1", type: "agent", status: "running" };
const PROBE_BOUND_MS = 5_000; // WATCHDOG_PROBE_TIMEOUT_MS
const LOSS_CANCEL_BOUND_MS = 15_000; // TURN_LOSS_SHELL_CANCEL_MS

/** An rpc.tasks fake: list() serves the current rows; a confirmed cancel removes its row. */
function taskRpcFake(tasks) {
    const state = { tasks: [...tasks] };
    const list = vi.fn(async () => ({ tasks: [...state.tasks] }));
    const cancel = vi.fn(async ({ id }) => {
        state.tasks = state.tasks.filter((task) => String(task.id) !== String(id));
        return { cancelled: true };
    });
    return { rpc: { tasks: { list, cancel } }, list, cancel };
}

describe("issue 478: the inactivity watchdog probes live background work", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("re-arms while a live background task runs; the turn completes when it ends", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession();
        const { rpc, list, cancel } = taskRpcFake([RUNNING_AGENT_TASK]);
        fake.rpc = rpc;
        // The quiet shell finishes at 13s (4× the 3s threshold): the CLI
        // delivers its notification and the model completes the turn.
        fake.onSend = () => {
            setTimeout(() => {
                fake.emit("assistant.message", { data: { content: "Shell done." } });
                fake.emit("session.idle", { data: {} });
            }, 13_000);
        };
        const managed = new ManagedSession("quiet-shell-alive", fake, {
            turnInactivityTimeoutMs: 3_000,
        });

        const turn = managed.runTurn("start a quiet attached shell and wait");
        await vi.advanceTimersByTimeAsync(14_000);
        const result = await turn;

        expect(result.type).toBe("completed");
        expect(fake.aborted).toBe(false);
        // The threshold was reached several times (3s, 6s, 9s, 12s) and each
        // time the probe found the live task instead of firing.
        expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(cancel).not.toHaveBeenCalled();
    });

    it("a hung tasks.list still fires, bounded by the probe and the teardown deadline", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession();
        fake.rpc = { tasks: { list: vi.fn(() => new Promise(() => {})), cancel: vi.fn() } };
        const managed = new ManagedSession("hung-rpc", fake, {
            turnInactivityTimeoutMs: 3_000,
        });

        let settled = false;
        const turn = managed.runTurn("prompt");
        void turn.then(() => { settled = true; }, () => { settled = true; });

        // On main the watchdog fires right at the 3s threshold. With the
        // probe, the turn must still be in flight just past it.
        await vi.advanceTimersByTimeAsync(3_100);
        expect(settled).toBe(false);

        // Probe bound, then the loss teardown's own bounded cancel attempt.
        await vi.advanceTimersByTimeAsync(PROBE_BOUND_MS + LOSS_CANCEL_BOUND_MS + 500);
        expect(settled).toBe(true);
        const result = await turn;
        expect(result.type).toBe("error");
        expect(result.message).toContain(TURN_INACTIVITY_ERROR_MARKER);
        expect(isCopilotConnectionClosedError(result.message)).toBe(true);
        expect(fake.aborted).toBe(true);
    });

    it("fires at the threshold when the CLI answers with no live tasks", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession();
        const { rpc, list } = taskRpcFake([]);
        fake.rpc = rpc;
        const managed = new ManagedSession("no-live-work", fake, {
            turnInactivityTimeoutMs: 3_000,
        });

        const turn = managed.runTurn("prompt");
        await vi.advanceTimersByTimeAsync(3_500);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(result.message).toContain(TURN_INACTIVITY_ERROR_MARKER);
        expect(isCopilotConnectionClosedError(result.message)).toBe(true);
        // The probe consulted the CLI before firing (never on main).
        expect(list).toHaveBeenCalled();
    });

    it("an exited runtime fires even when the task list looks alive", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession();
        const { rpc, list } = taskRpcFake([RUNNING_AGENT_TASK]);
        fake.rpc = rpc;
        const managed = new ManagedSession("dead-runtime", fake, {
            turnInactivityTimeoutMs: 3_000,
        });
        const exit = { pid: 4242, code: 1, signal: null, requested: false, duringStartup: false };
        // An inert watch (listeners never called) isolates the probe's own
        // exit check from the runtime guard, which would settle the turn by
        // itself through onExit.
        managed.bindRuntimeWatch({ bound: false, exit: () => exit, onExit: () => () => {} });

        const turn = managed.runTurn("prompt");
        await vi.advanceTimersByTimeAsync(3_500);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(isCopilotConnectionClosedError(result.message)).toBe(true);
        // The probe never trusts the RPC once the runtime is gone.
        expect(list).not.toHaveBeenCalled();
    });
});

describe("issue 478: a genuine loss ends the turn's background shells", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("a turn-timeout loss cancels background tasks for a session WITHOUT a workspace", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession(); // silence after ack
        const { rpc, cancel } = taskRpcFake([RUNNING_AGENT_TASK]);
        fake.rpc = rpc;
        const managed = new ManagedSession("timeout-no-workspace", fake, {
            turnInactivityTimeoutMs: 0,
            turnTimeoutMs: 3_000,
        });

        const turn = managed.runTurn("prompt");
        await vi.advanceTimersByTimeAsync(4_000);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(result.message).toContain("taking too long");
        expect(fake.aborted).toBe(true);
        // On main the cancel is gated on config.workspaceAttach and never runs here.
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ id: "t1" }));
    });

    it("a turn-timeout loss still cancels background tasks for a workspace session", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession(); // silence after ack
        const { rpc, cancel } = taskRpcFake([RUNNING_AGENT_TASK]);
        fake.rpc = rpc;
        const managed = new ManagedSession("timeout-workspace", fake, {
            turnInactivityTimeoutMs: 0,
            turnTimeoutMs: 3_000,
            workspaceAttach: { path: "/tmp/i478-workspace" },
        });

        const turn = managed.runTurn("prompt");
        await vi.advanceTimersByTimeAsync(4_000);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(result.message).toContain("taking too long");
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("an inactivity loss with a hung CLI settles within its bounds and leaves no timer armed", async () => {
        vi.useFakeTimers();
        const fake = new FakeCopilotSession();
        fake.rpc = { tasks: { list: vi.fn(() => new Promise(() => {})), cancel: vi.fn() } };
        const managed = new ManagedSession("hung-rpc-workspace", fake, {
            turnInactivityTimeoutMs: 3_000,
            workspaceAttach: { path: "/tmp/i478-workspace" },
        });

        const turn = managed.runTurn("prompt");
        // Threshold, probe bound, then the teardown's bounded cancel attempt.
        await vi.advanceTimersByTimeAsync(3_000 + PROBE_BOUND_MS + LOSS_CANCEL_BOUND_MS + 500);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(result.message).toContain(TURN_INACTIVITY_ERROR_MARKER);
        // Nothing stays armed: guard timers, probe timer, and the teardown's
        // deadline waits are all cleared once the turn settles.
        expect(vi.getTimerCount()).toBe(0);
    });

    it("a hung CLI RPC falls back to killing the listed shells by pid, within the reserve", async () => {
        vi.useFakeTimers();
        const host = fakeProcessHost({ now: () => Date.now() });
        const startedAt = Date.now();
        host.add({ pid: 7478, ppid: 1, pgid: 7478, start: startedAt });
        const fake = new FakeCopilotSession();
        const shellRow = { id: "s1", type: "shell", status: "running", pid: 7478, startedAt };
        // The first list feeds the shell listing (knownShells); every later
        // list — the watchdog probe and the teardown's cancel — hangs: the
        // wedged-but-alive CLI the watchdog's error message names.
        let listedOnce = false;
        fake.rpc = {
            tasks: {
                list: vi.fn(() => {
                    if (listedOnce) return new Promise(() => {});
                    listedOnce = true;
                    return Promise.resolve({ tasks: [shellRow] });
                }),
                cancel: vi.fn(),
            },
        };
        const managed = new ManagedSession("hung-rpc-pid-kill", fake, {
            turnInactivityTimeoutMs: 3_000,
        });
        managed.processHost = host;
        managed.bindRuntimeWatch({ bound: true, exit: () => null, onExit: () => () => {} });
        fake.emit("session.background_tasks_changed", { data: {} });
        await vi.advanceTimersByTimeAsync(10);
        expect(managed.listedShells()).toHaveLength(1);

        const turn = managed.runTurn("prompt");
        // Threshold, probe bound, then the teardown: the hung cancel consumes
        // its share of the deadline and the pid kill runs in the reserve.
        await vi.advanceTimersByTimeAsync(3_000 + PROBE_BOUND_MS + LOSS_CANCEL_BOUND_MS + 500);
        const result = await turn;

        expect(result.type).toBe("error");
        expect(result.message).toContain(TURN_INACTIVITY_ERROR_MARKER);
        // The CLI could not cancel, so the shell died by pid on this worker
        // (its own pid or its group), and the confirmed kill pruned the list.
        expect(host.kills.some((target) => Math.abs(target) === 7478)).toBe(true);
        expect(host.table.has(7478)).toBe(false);
        expect(managed.listedShells()).toHaveLength(0);
    });
});
