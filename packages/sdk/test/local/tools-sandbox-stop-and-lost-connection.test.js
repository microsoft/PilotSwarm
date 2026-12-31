/**
 * Cases in which a session could stand still or read a wrong end: a command that does not end after a Stop, a connection that
 * breaks for longer than the look for the result, a pod that goes away slowly, and a session whose orchestration version was retired. The whole way of a session, with a scripted model.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DURABLE_SESSION_ORCHESTRATION_NAME, PilotSwarmWorker, ToolsSandboxProviderError } from "../../dist/index.js";
import { CALL_MAY_STILL_RUN, CALL_WAS_CUT } from "../../dist/tools-sandbox-call-end.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 240_000 };
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const fail = (code, message) => new ToolsSandboxProviderError({ code, message, retryable: ["PROVIDER_UNAVAILABLE", "WORKSPACE_UNAVAILABLE", "RELEASE_UNCONFIRMED", "SANDBOX_BUSY"].includes(code) });
const isStart = (req) => req.intent !== "reconcile" && req.member?.role === "agent";

/** The person writes the commands: `RUN one ;; two`. "BG:" starts one in the background, "READ:" reads a background one. */
function respond(_request, position) {
    const commands = /RUN ([^\n]*)/.exec(position.lastUserText)?.[1].split(" ;; ") ?? [];
    // A model that starts its turn again is told what already ran, and does not run it again.
    if (position.lastUserText.includes("Work in this session was interrupted.")) return { content: `SAID ${position.lastUserText}` };
    const command = commands[position.step];
    if (!command) return { content: `SAID ${position.toolResults.join(" | ")}` };
    if (command.startsWith("BG:")) return { tools: [{ name: "bash", args: { command: command.slice(3), description: "work", mode: "async", shellId: "job" } }] };
    if (command.startsWith("READ:")) return { tools: [{ name: "read_bash", args: { shellId: "job", delay: 30 } }] };
    return { tools: [{ name: "bash", args: { command, description: "work", initial_wait: 100 } }] };
}

async function withStack(body, options = {}) {
    const prompts = [];
    const stack = await startScenarioStack(getEnv(), { ...options, respond: (request, position) => {
        if (request.tools?.length) prompts.push(JSON.stringify(request.messages));
        return respond(request, position);
    } });
    /** acquire(req), invoke(call, run, req), lookup(ref, run), cancel(ref, run), stop(req): each may throw or wait. */
    const faults = {};
    const starts = [];
    const { acquire, stop } = stack.provider;
    stack.provider.acquire = async function (req) {
        if (isStart(req)) starts.push(req.binding.allocationId);
        await faults.acquire?.(req);
        // The cleanup pass only looks at old calls, and sends no catalog.
        const handle = await acquire.call(this, req.catalog?.ref ? req : { ...req, catalog: stack.lastCatalog });
        if (req.catalog?.ref) stack.lastCatalog = req.catalog;
        const { sandbox } = handle;
        const through = (name) => async (first, ...rest) => {
            const run = () => sandbox[name](first, ...rest);
            return faults[name] ? faults[name](first, run, req) : run();
        };
        return { ...handle, sandbox: { ...sandbox, invoke: through("invoke"), lookup: through("lookup"), cancel: through("cancel") } };
    };
    stack.provider.stop = async function (req) { await faults.stop?.(req); return stop.call(this, req); };
    const { mgmt } = stack.portal.transport;
    const query = async (sql, args = []) => (await stack.sqlPool.query(sql.replaceAll("$S", `"${getEnv().cmsSchema}"`), args)).rows;
    const workers = [];
    const x = {
        stack, faults, starts, prompts, mgmt, query,
        folder: (name) => { const dir = path.join(stack.sharedRoot, name); fs.mkdirSync(dir, { recursive: true }); return dir; },
        open: async (extra = {}) => (await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED, ...extra })).sessionId,
        send: (sessionId, prompt) => stack.call("sendMessage", { sessionId, prompt }),
        events: (sessionId, after = 0) => mgmt.getSessionEvents(sessionId, after, 500),
        seq: async (sessionId) => Math.max(0, ...(await x.events(sessionId)).map((e) => Number(e.seq))),
        /** What the person reads after `after`, once the session is quiet again. */
        answer: async (sessionId, after, timeout = 90_000) => {
            const seen = {};
            await expect.poll(async () => {
                const events = await x.events(sessionId, after);
                const { status, error } = await mgmt.getSession(sessionId);
                Object.assign(seen, { status, error, texts: events.filter((e) => e.eventType === "assistant.message").map((e) => e.data?.content).filter(Boolean),
                    types: events.map((e) => e.eventType) });
                return (seen.texts.length > 0 && status === "idle") || (status === "error" && Boolean(error) && seen.types.includes("session.turn_completed"));
            }, { timeout, interval: 200 }).toBe(true);
            return [...seen.texts, ...(seen.status === "error" ? [seen.error] : [])].join("\n");
        },
        say: async (sessionId, prompt, timeout) => { const after = await x.seq(sessionId); await x.send(sessionId, prompt); return x.answer(sessionId, after, timeout); },
        box: async (sessionId) => {
            const [row] = await query("SELECT s.* FROM $S.tools_sandboxes s JOIN $S.session_sandbox_bindings b USING (sandbox_id) WHERE b.session_id = $1", [sessionId]);
            return { id: row.sandbox_id, state: row.compute_state, allocation: row.allocation_id, version: Number(row.version) };
        },
        calls: (sessionId) => query("SELECT tool_name, status, job_tree_state FROM $S.managed_tool_calls WHERE session_id = $1 ORDER BY created_at", [sessionId]),
        /** The idle stop, without the minutes. */
        stop: async (sessionId) => {
            const { id, version } = await x.box(sessionId);
            await stack.call("stopToolsSandboxCompute", { sandboxId: id, version });
            await expect.poll(async () => (await x.box(sessionId)).state, { timeout: 20_000 }).toBe("stopped");
        },
        shared: () => stack.call("createToolsSandbox", { name: "box", profileId: "proc-runtime24", idempotencyKey: randomUUID() }),
        /** What the commands of the last turns gave the agent. */
        results: async (sessionId) => (await x.events(sessionId)).filter((e) => e.eventType === "tool.execution_complete").map((e) => JSON.stringify(e.data)),
        secondWorker: async () => {
            const worker = new PilotSwarmWorker({ ...stack.worker.config, workerNodeId: `second-${randomUUID().slice(0, 6)}`,
                toolsSandboxProviders: [stack.provider], workspaceProvider: stack.workspaceProvider });
            await worker.start();
            workers.push(worker);
            return worker;
        },
    };
    try { await body(x); } finally { for (const w of workers) await w.stop().catch(() => {}); await stack.stop(); }
}

/** The agent's note after a new start of the sandbox. */
const RESTARTED = "Sandbox compute restarted after being stopped";
const running = (x, id) => expect.poll(async () => (await x.calls(id)).at(-1)?.status, { timeout: 30_000 }).toBe("pending");


describe("a command that does not end after a Stop", () => {
    /** The agent's command goes on after the Stop, and the sandbox cannot end it. */
    async function stopped(x) {
        const id = await x.open();
        await x.say(id, "RUN true");
        x.faults.cancel = async () => { throw fail("RELEASE_UNCONFIRMED", "The command does not end."); };
        await x.send(id, "RUN while true; do date +%s%N > beat; sleep 0.2; done");
        await running(x, id);
        expect(await x.mgmt.stopSessionTurn(id)).toMatchObject({ outcome: "stopped" });
        return id;
    }
    const beats = async (x) => {
        const read = () => { try { return fs.readFileSync(path.join(x.stack.aliceSandboxDir, "beat"), "utf8"); } catch { return ""; } };
        const before = read();
        await pause(900);
        return read() !== before;
    };

    it("the session goes on beside it, the agent reads that it may still run, and a stop of the sandbox ends it", TIMEOUT, () => withStack(async (x) => {
        const id = await stopped(x);
        expect(await x.say(id, "RUN echo next")).toContain("next");
        expect(x.prompts.at(-1)).toContain("An earlier command may still run and change files: bash");
        // Nobody waits for it any more, so its row is closed, and the portal has its end.
        expect((await x.calls(id)).map((call) => [call.status, call.job_tree_state])).toEqual([["completed", "exited"], ["cancelled", "running"], ["completed", "exited"]]);
        expect(await beats(x)).toBe(true);
        await x.stop(id);
        expect(await beats(x)).toBe(false);
        expect((await x.calls(id)).filter((call) => call.status === "pending" || call.job_tree_state !== "exited")).toEqual([]);
        expect((await x.results(id)).filter((end) => end.includes(CALL_MAY_STILL_RUN))).toHaveLength(1);
        expect(await x.say(id, "RUN echo again")).toContain("again");
    }));

    const stateOf = (x, sandboxId) => async () => (await x.query("SELECT compute_state FROM $S.tools_sandboxes WHERE sandbox_id = $1", [sandboxId]))[0].compute_state;

    it("deleting the session releases the sandbox at once, and the command ends with it", TIMEOUT, () => withStack(async (x) => {
        const id = await stopped(x);
        const state = stateOf(x, (await x.box(id)).id);
        await x.mgmt.deleteSession(id);
        await expect.poll(state, { timeout: 20_000 }).toBe("deleted");
        expect(await beats(x)).toBe(false);
    }));

    it("ending the session stops the sandbox, and the command ends with it", TIMEOUT, () => withStack(async (x) => {
        const id = await stopped(x);
        const state = stateOf(x, (await x.box(id)).id);
        await x.mgmt.completeSession(id, "the end");
        // The pod waits for its commands. This one never ends, so the wait takes the whole 10 minutes after the order.
        await x.query("UPDATE $S.managed_tool_calls SET cancel_requested_at = now() - interval '11 minutes' WHERE cancel_requested_at IS NOT NULL");
        await expect.poll(state, { timeout: 30_000 }).toBe("stopped");
        expect(await beats(x)).toBe(false);
    }));
});

describe("a connection that breaks during a command", () => {
    it.each(["refuses at once", "does not answer"])("the network %s: the call asks on, and when it is back the agent gets the real result in the same turn", TIMEOUT, (how) => withStack(async (x) => {
        const id = await x.open();
        await x.say(id, "RUN true");
        let down = false;
        x.faults.acquire = async (req) => {
            if (!down) return;
            if (how === "does not answer") await new Promise((_, reject) => { const stop = () => reject(fail("PROVIDER_UNAVAILABLE", "No answer.")); if (req.signal?.aborted) stop(); else { req.signal?.addEventListener("abort", stop, { once: true }); setTimeout(stop, 5_000); } });
            throw fail("PROVIDER_UNAVAILABLE", "No connection.");
        };
        x.faults.invoke = async (call, run) => {
            if (!String(call.arguments.command).includes("work")) return run();
            run().catch(() => {});
            await pause(300);
            down = true;
            throw fail("PROVIDER_UNAVAILABLE", "The connection broke.");
        };
        const done = x.say(id, "RUN echo work >> runs.txt; sleep 2; echo end >> runs.txt; cat runs.txt");
        await expect.poll(() => down, { timeout: 30_000 }).toBe(true);
        await pause(8_000);
        // Nobody knows how it ended, so nobody writes anything down.
        expect((await x.calls(id)).at(-1)).toMatchObject({ status: "pending", job_tree_state: "running" });
        down = false;
        const answer = await done;
        expect(answer).toContain('"stdout":"work\\nend\\n"');
        expect(await x.say(id, "RUN cat runs.txt")).toContain('"stdout":"work\\nend\\n"');
    }));

    it("the person presses Stop while the network is away: the call ends at once, and the next message says that it may still run", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        await x.say(id, "RUN true");
        let down = false;
        x.faults.acquire = async () => { if (down) throw fail("PROVIDER_UNAVAILABLE", "No connection."); };
        x.faults.cancel = async (_ref, run) => { if (down) throw fail("PROVIDER_UNAVAILABLE", "No connection."); return run(); };
        x.faults.invoke = async (call, run) => {
            if (!String(call.arguments.command).includes("work")) return run();
            run().catch(() => {});
            await pause(300);
            down = true;
            throw fail("PROVIDER_UNAVAILABLE", "The connection broke.");
        };
        await x.send(id, "RUN echo work >> runs.txt; sleep 2; echo end >> runs.txt; cat runs.txt");
        await expect.poll(() => down, { timeout: 30_000 }).toBe(true);
        await pause(4_000);
        expect(await x.mgmt.stopSessionTurn(id)).toMatchObject({ outcome: "stopped" });
        expect((await x.calls(id)).at(-1)).toMatchObject({ status: "cancelled", job_tree_state: "unknown" });
        down = false;
        const prompts = x.prompts.length;
        await x.say(id, "RUN cat runs.txt");
        // The next command asks for the earlier one first, and its result comes after all.
        expect((await x.calls(id)).map((call) => [call.status, call.job_tree_state])).toEqual([["completed", "exited"], ["completed", "exited"], ["completed", "exited"]]);
        expect((await x.results(id)).filter((end) => end.includes(CALL_MAY_STILL_RUN))).toHaveLength(1);
        expect(x.prompts.length).toBeGreaterThan(prompts);
    }));
});

it("a person stops the sandbox during a command, and its pod goes away slowly: the agent and the portal read that the command was cut", TIMEOUT, () => withStack(async (x) => {
    const id = await x.open();
    await x.say(id, "RUN true");
    const { id: sandboxId, version, allocation } = await x.box(id);
    let goes;
    const gone = new Promise((resolve) => { goes = resolve; });
    let isGone = false;
    x.faults.invoke = (call, run) => Promise.race([run(), gone.then(() => { throw fail("ALLOCATION_LOST", "The pod is lost."); })]);
    x.faults.acquire = async (req) => { if (isGone && req.binding.allocationId === allocation) throw fail("ALLOCATION_LOST", "The pod is lost."); };
    x.faults.stop = async () => { isGone = true; goes(); await pause(1_500); };
    const after = await x.seq(id);
    await x.send(id, "RUN sleep 60");
    await running(x, id);
    await x.stack.call("stopToolsSandboxCompute", { sandboxId, version });
    expect(await x.answer(id, after)).toContain(CALL_WAS_CUT);
    // The release tells the portal, and then the agent has the same words: one card, by the ID of the call.
    const ends = (await x.events(id, after)).filter((e) => e.eventType === "tool.execution_complete").map(({ data }) => [data.toolCallId, data.result.content.includes(CALL_WAS_CUT)]);
    expect(ends).toEqual([[ends[0][0], true], [ends[0][0], true]]);
    x.faults.invoke = null;
    expect(await x.say(id, "RUN echo next")).toContain("next");
}));

it("the clean-up ends the commands of a session whose orchestration version was retired, because its program has ended", TIMEOUT, () => withStack(async (x) => {
    const sessionId = randomUUID();
    const catalog = x.stack.worker._catalog;
    await catalog.createSession(sessionId, { model: FIXTURE_QUALIFIED_MODEL, owner: { provider: "test", subject: "ana" }, toolsSandbox: DEDICATED,
        resolvedToolsSandboxProfile: { providerId: x.stack.provider.id, profileId: DEDICATED.profileId, profileRevision: "r1" } });
    const { sandboxId, lifetimeId } = await catalog.requireSessionSandboxBinding(sessionId);
    await x.query(`INSERT INTO $S.managed_tool_calls (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id, tool_name, execution_class, arguments_canonical,
        input_hash, pinned_context_digest, original_allocation_id, original_start_id, original_lease_epoch) VALUES ($1, $2, 'agent', 'open', $3, '0.0', 'c', 'bash', 'write', '{}', 'h', 'd', 'a', 's', 1)`, [sandboxId, lifetimeId, sessionId]);
    await x.query("UPDATE $S.tools_sandboxes SET compute_state = 'running', allocation_id = 'a' WHERE sandbox_id = $1", [sandboxId]);
    await catalog.updateSession(sessionId, { orchestrationId: `session-${sessionId}` });
    await x.mgmt._duroxideClient.startOrchestrationVersioned(`session-${sessionId}`, DURABLE_SESSION_ORCHESTRATION_NAME,
        { sessionId, config: { model: FIXTURE_QUALIFIED_MODEL }, sourceOrchestrationVersion: "1.0.47", iteration: 1, blobEnabled: false }, "1.0.47");
    await expect.poll(async () => (await catalog.getSession(sessionId)).lastError, { timeout: 30_000 }).toContain("retired orchestration version 1.0.47");
    await expect.poll(async () => await x.query("SELECT cancel_requested_at IS NOT NULL AS ordered FROM $S.managed_tool_calls WHERE session_id = $1", [sessionId]), { timeout: 30_000 }).toEqual([{ ordered: true }]);
}));
