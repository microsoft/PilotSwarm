/**
 * A long quiet tool call in a sandbox, with the real Copilot CLI and a scripted model.
 *
 * The sandbox runs the command, so the Worker's CLI has no task for it and sends no events until it
 * ends. The inactivity watchdog must count a sandbox call of this turn that still runs as live work,
 * and must still find a turn that is really lost.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedSession, TURN_INACTIVITY_ERROR_MARKER } from "../../src/managed-session.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { ToolsSandboxProviderError, ToolsSandboxProviderRegistry } from "../../src/index.ts";
import { CALL_MAY_STILL_RUN } from "../../src/tools-sandbox-call-end.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { selectFixtureBuiltIns } from "../helpers/tools-sandbox-builtin-fixtures.mjs";

const TIMEOUT = 120_000;
const MODEL = "gpt-5.6-terra";
const SILENCE_MS = 3_000;
const LONG_MS = 3 * SILENCE_MS;
const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const never = () => new Promise(() => {});

const cleanups = [];
afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()();
});

/** One Dedicated session. `call` is what the sandbox does for `bash`; `start` runs before the sandbox is ready. `background`: its command goes on after the call. */
async function openSession({ background = false, sdkVersion = "v2", call = async () => {}, start = async () => {}, respond, turnTimeoutMs = 60_000 }) {
    const home = mkdtempSync(join(tmpdir(), "ps-long-call-"));
    const workDir = join(home, "work");
    mkdirSync(workDir);
    const sessionId = randomUUID();
    const sandboxId = `sb-${sessionId.slice(0, 8)}`;
    const base = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:work": workDir } });
    const calls = [];
    const cancelled = [];
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: base.id,
        listProfiles: () => base.listProfiles(),
        releaseSession: (request) => base.releaseSession(request), stop: (request) => base.stop(request), release: (request) => base.release(request),
        acquire: async (request) => {
            if ((request.intent ?? "invoke") === "invoke") await start();
            const acquired = await base.acquire(request);
            return {
                ...acquired,
                sandbox: {
                    ...acquired.sandbox,
                    invoke: async (managedCall, signal) => {
                        const entry = { command: managedCall.arguments.command, endedAt: null };
                        calls.push(entry);
                        try {
                            await call(signal);
                        } finally {
                            entry.endedAt = Date.now();
                        }
                        return {
                            callId: managedCall.callId, ref: managedCall.ref, jobTreeState: background ? "running" : "exited", exitCode: 0,
                            result: { textResultForLlm: "BUILD OK", resultType: "success" },
                        };
                    },
                    ...(background ? {
                        cancel: async (ref) => { cancelled.push(ref.callId); },
                        lookup: async (ref) => ({ status: "completed", outcome: { callId: ref.callId, ref, exitCode: 0, jobTreeState: cancelled.includes(ref.callId) ? "exited" : "running",
                            result: { textResultForLlm: "BUILD OK", resultType: "success" } } }),
                    } : {}),
                },
            };
        },
    });
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    authority.registerDedicatedSandbox({
        sandboxId, ownerId: "entra:ana", providerId: base.id, profileId: "proc-runtime24", profileRevision: "r1",
        workspaceRef: `wsref:${sandboxId}`, workspaceRevision: "w1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life-1", kind: "dedicated", sandboxId });

    const requests = [];
    const server = await createNativeCopilotProvider((body) => {
        requests.push(body);
        return respond(body);
    });
    const policy = await createFeaturePolicy();
    const manager = new SessionManager(undefined, null, {
        modelProviders: new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        }),
        turnTimeoutMs,
        turnInactivityTimeoutMs: SILENCE_MS,
        nativeSubagents: "sync",
    }, join(home, "session-state"));
    manager.setFeatureFlagCache(policy.cache);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    manager.setToolsSandboxRuntime({
        providers,
        authority,
        journal,
        writerLeases,
        describeWorkspace: async () => ({
            workspaceRef: `wsref:${sandboxId}`,
            revision: "w1",
            folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work-1", readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        }),
        resolveSessionOpenCapabilities: async (_sessionId, _binding, options) => ({
            capabilities: {
                tools: ["bash"],
                builtInTools: selectFixtureBuiltIns(["bash"], options?.toolFamily ?? "standard"),
                mcpServers: [],
                supportsScripts: false,
            },
        }),
    });
    cleanups.push(async () => {
        await manager.shutdown();
        await policy.cache.stop();
        await server.close();
        await base.shutdownAll();
        rmSync(home, { recursive: true, force: true });
    });
    const options = {
        model: `fixture:${MODEL}`, workingDirectory: workDir, copilotSdkVersion: sdkVersion, ignoreCopilotSdkEnvOverride: true,
    };
    manager.setConfig(sessionId, options);
    const session = await manager.getOrCreate(sessionId, options, { turnIndex: 0 });
    return { manager, session, requests, calls, cancelled, run: () => session.runTurn("build it", { turnIndex: 0 }) };
}

const toolTexts = (body) => body.messages.filter((message) => message.role === "tool").map((message) => message.content);
const build = { name: "bash", args: { command: "make", description: "build" } };
/** A model that starts the build, and then does what `then` says with the result. */
const buildThen = (then) => (body) => (toolTexts(body).length === 0 ? { tools: [build] } : then(body));
const done = () => ({ content: "DONE" });

describe("a long quiet call in a sandbox", () => {
    it.each(["v1", "v2"])("a call three times longer than the silence limit ends normally (Copilot SDK %s)", { timeout: TIMEOUT }, async (sdkVersion) => {
        let otherTurn = null;
        const h = await openSession({
            sdkVersion,
            call: async () => {
                await after(LONG_MS);
                otherTurn = h.manager.toolsSandboxDispatcher.hasRunningCall(new AbortController().signal);
            },
            respond: buildThen(done),
        });
        const turn = await h.run();
        expect(turn).toMatchObject({ type: "completed", content: "DONE" });
        expect(toolTexts(h.requests.at(-1))[0]).toContain("BUILD OK");
        expect(h.calls).toHaveLength(1);
        expect(otherTurn, "a running call counts only for the turn that made it").toBe(false);
    });

    it("the wait for a sandbox that starts slowly is part of the call", { timeout: TIMEOUT }, async () => {
        const h = await openSession({ start: () => after(LONG_MS), respond: buildThen(done) });
        expect(await h.run()).toMatchObject({ type: "completed", content: "DONE" });
        expect(h.calls).toHaveLength(1);
    });

    it("a long call of a native sub-agent protects the turn too", { timeout: TIMEOUT }, async () => {
        const h = await openSession({
            call: () => after(LONG_MS),
            respond: (body) => {
                const isHelper = !(body.tools ?? []).some((tool) => (tool.function?.name ?? tool.name) === "task");
                if (isHelper) return buildThen(() => ({ content: "BUILT" }))(body);
                return toolTexts(body).length === 0
                    ? { tools: [{ name: "task", args: { agent_type: "swarm-task", name: "builder", description: "d", prompt: "build", mode: "sync" } }] }
                    : done();
            },
        });
        expect(await h.run()).toMatchObject({ type: "completed", content: "DONE" });
        expect(h.calls).toHaveLength(1);
    });

    it("silence without a running call is still a lost turn", { timeout: TIMEOUT }, async () => {
        const h = await openSession({ respond: never });
        const turn = await h.run();
        expect(turn.type).toBe("error");
        expect(turn.message).toContain(TURN_INACTIVITY_ERROR_MARKER);
        expect(h.calls).toHaveLength(0);
    });

    it("a call that has ended protects the turn no longer", { timeout: TIMEOUT }, async () => {
        const h = await openSession({ call: () => after(LONG_MS), respond: buildThen(never) });
        const turn = await h.run();
        expect(turn.type).toBe("error");
        expect(turn.message).toContain(TURN_INACTIVITY_ERROR_MARKER);
        expect(h.calls).toHaveLength(1);
        expect(h.calls[0].endedAt, "the call itself was not cut off").not.toBeNull();
        expect(toolTexts(h.requests.at(-1))[0]).toContain("BUILD OK");
    });

    it("a call whose sandbox died ends, and the model reads that it gave no result", { timeout: TIMEOUT }, async () => {
        const h = await openSession({
            call: async () => {
                await after(LONG_MS);
                throw new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "The sandbox machine is gone." });
            },
            respond: buildThen(done),
        });
        expect(await h.run()).toMatchObject({ type: "completed", content: "DONE" });
        expect(toolTexts(h.requests.at(-1))[0]).toContain(CALL_MAY_STILL_RUN);
    });

    it("a call that never ends is stopped by the limit of the whole turn", { timeout: TIMEOUT }, async () => {
        let aborted = false;
        const h = await openSession({
            turnTimeoutMs: LONG_MS,
            call: (signal) => new Promise((_, reject) => {
                signal.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); }, { once: true });
            }),
            respond: buildThen(done),
        });
        const turn = await h.run();
        expect(turn).toMatchObject({ type: "error", message: "Copilot was taking too long to process and was killed." });
        await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 10_000 });
    });

    it.each([
        ["the limit of the whole turn ends the background commands that it started, before the turn returns", 2_000, 1],
        ["a lost turn leaves its background commands alone", 60_000, 0],
    ])("%s", { timeout: TIMEOUT }, async (_name, turnTimeoutMs, ended) => {
        const h = await openSession({ background: true, turnTimeoutMs, respond: buildThen(never) });
        expect(await h.run()).toMatchObject({ type: "error" });
        expect([h.calls.length, h.cancelled.length]).toEqual([1, ended]);
    });

    it("a call that ends while the CLI answers the watchdog still protects the turn, until its result event comes", async () => {
        vi.useFakeTimers();
        try {
            const listeners = new Map();
            const emit = (type, data) => { for (const handler of [...listeners.get("*") ?? [], ...listeners.get(type) ?? []]) handler({ type, data }); };
            let running = true;
            const list = vi.fn(async () => { await after(1_000); return { tasks: [] }; });
            const abort = vi.fn();
            const session = new ManagedSession("ends-during-probe", {
                registerTools() {},
                on(...args) {
                    const [handler, type = "*"] = args.reverse();
                    listeners.set(type, [...(listeners.get(type) ?? []), handler]);
                    return () => {};
                },
                async send() {
                    setTimeout(() => { running = false; }, SILENCE_MS + 500);
                    setTimeout(() => {
                        emit("assistant.message", { content: "DONE" });
                        emit("session.idle", {});
                    }, SILENCE_MS + 1_500);
                },
                abort,
                rpc: { tasks: { list, cancel: vi.fn() } },
            }, {
                turnInactivityTimeoutMs: SILENCE_MS,
                toolsSandboxManaged: {
                    catalog: { ref: "c", digest: "d", tools: [] },
                    reconcileBeforeTurn: async () => ({ blocked: false, resolved: [], runningCalls: [] }),
                    hasRunningCall: () => running,
                },
            });
            const turn = session.runTurn("build it", { turnIndex: 0 });
            await vi.advanceTimersByTimeAsync(SILENCE_MS + 2_000);
            expect(await turn).toMatchObject({ type: "completed", content: "DONE" });
            expect(list).toHaveBeenCalledTimes(1);
            expect(abort).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        ["with a sandbox, the time limit aborts the model at once, also when the CLI lists its tasks slowly", true, 1],
        ["without a sandbox, the time limit first asks the CLI which tasks it will end", false, 0],
    ])("%s", async (_name, sandbox, abortsAtOnce) => {
        vi.useFakeTimers();
        try {
            const list = vi.fn(async () => { await after(1_000); return { tasks: [] }; });
            const abort = vi.fn(async () => {});
            const session = new ManagedSession("limit-with-slow-list", {
                registerTools() {},
                on: () => () => {},
                async send() {},
                abort,
                rpc: { tasks: { list, cancel: vi.fn() } },
            }, {
                turnTimeoutMs: 2_000,
                turnInactivityTimeoutMs: 60_000,
                ...(sandbox ? { toolsSandboxManaged: {
                    catalog: { ref: "c", digest: "d", tools: [] },
                    reconcileBeforeTurn: async () => ({ blocked: false, resolved: [], runningCalls: [] }),
                } } : {}),
            });
            const turn = session.runTurn("build it", { turnIndex: 0 });
            await vi.advanceTimersByTimeAsync(2_010);
            expect(abort).toHaveBeenCalledTimes(abortsAtOnce);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(abort).toHaveBeenCalledTimes(1);
            expect(await turn).toMatchObject({ type: "error", message: "Copilot was taking too long to process and was killed." });
        } finally {
            vi.useRealTimers();
        }
    });

    it("a CLI that does not answer is a lost turn, also while a call runs", { timeout: TIMEOUT }, async () => {
        const h = await openSession({ call: (signal) => Promise.race([after(60_000), new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]), respond: buildThen(done) });
        // Only the question of the watchdog gets no answer. The clean-up before and after the run asks for the same list.
        const { tasks } = h.session.getCopilotSession().rpc;
        const list = tasks.list.bind(tasks);
        let unanswered = 0;
        vi.spyOn(tasks, "list").mockImplementation(() => (h.calls.length > 0 && unanswered === 0 ? (unanswered += 1, never()) : list()));
        const turn = await h.run();
        expect(h.calls, "the call was running").toHaveLength(1);
        expect(unanswered).toBe(1);
        expect(turn.type).toBe("error");
        expect(turn.message).toContain(TURN_INACTIVITY_ERROR_MARKER);
    });
});
