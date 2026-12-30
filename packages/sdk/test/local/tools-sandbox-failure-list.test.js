/**
 * What a person and an agent see when a sandbox fails: at its start, between two turns, during a command, and with folders
 * that do not mount. Each case is a real session: worker, portal runtime and Copilot CLI on PostgreSQL 16, with the model
 * scripted. The stand-in provider runs the real commands, and `faults` breaks it as a real provider breaks.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PilotSwarmWorker, ToolsSandboxProviderError } from "../../dist/index.js";
import { CALL_GAVE_NO_RESULT, CALL_WAS_CUT } from "../../dist/tools-sandbox-call-end.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { forkScenarioWorker } from "../helpers/tools-sandbox-worker-process.mjs";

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
    /** acquire(req), invoke(call, run, signal), lookup(ref, run), cancel(ref, run), stop(req): each may throw or wait. */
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
            const run = (signal = rest[0]) => sandbox[name](first, signal, ...rest.slice(1));
            return faults[name] ? faults[name](first, run, rest[0]) : run();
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

describe("a sandbox that does not start", () => {
    it("fails for a moment, at the first start and after an idle stop: the agent reads the reason, and the next message works", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        let left = 1;
        x.faults.acquire = async (req) => { if (isStart(req) && left-- > 0) throw fail("PROVIDER_UNAVAILABLE", "The cluster did not answer."); };
        expect(await x.say(id, "RUN echo one >> kept.txt")).toContain("The cluster did not answer.");
        expect(await x.say(id, "RUN echo two >> kept.txt; cat kept.txt")).toContain('"stdout":"two\\n"');
        const first = (await x.box(id)).allocation;
        await x.stop(id);
        left = 1;
        expect(await x.say(id, "RUN echo three >> kept.txt")).toContain("The cluster did not answer.");
        const answer = await x.say(id, "RUN echo four >> kept.txt; cat kept.txt");
        expect(answer).toContain('"stdout":"two\\nfour\\n"');
        expect(answer).toContain(RESTARTED);
        const { allocation, state } = await x.box(id);
        expect([state, allocation === first]).toEqual(["running", false]);
    }));

    it("fails for good, at the first start and after an idle stop: each message gives the reason, and it works once the cause is gone", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        let broken = true;
        x.faults.acquire = async (req) => { if (isStart(req) && broken) throw fail("PROFILE_UNAVAILABLE", "The sandbox did not start. The secret is refused."); };
        const refused = async () => {
            for (const text of ["RUN echo a", "RUN echo b"]) expect(await x.say(id, text)).toContain("The secret is refused.");
            expect(await x.box(id)).toMatchObject({ state: "stopped" });
        };
        await refused();
        broken = false;
        expect(await x.say(id, "RUN echo mine > kept.txt; cat kept.txt")).toContain("mine");
        await x.stop(id);
        broken = true;
        await refused();
        broken = false;
        expect(await x.say(id, "RUN cat kept.txt")).toContain("mine");
    }));

    it("takes longer than its limit: the agent reads it, and a later message gets the same start", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        let ready = false;
        x.faults.acquire = async (req) => { if (isStart(req) && !ready) { await pause(1_000); throw fail("PROVIDER_UNAVAILABLE", "Timed out waiting for sandbox compute to become ready"); } };
        for (const text of ["RUN echo one", "RUN echo two"]) expect(await x.say(id, text)).toContain("Timed out waiting for sandbox compute to become ready");
        ready = true;
        expect(await x.say(id, "RUN echo three")).toContain("three");
        expect(new Set(x.starts).size, "one sandbox, not three").toBe(1);
    }));
});

describe("a sandbox that is lost, stopped or not released", () => {
    it("is lost while the session is idle, or while the agent reads: the call says so, and the next message goes on with its files in a new sandbox", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        const goesOn = async (lost) => {
            const answer = await x.say(id, "RUN cat kept.txt");
            expect(answer).toContain("mine");
            expect(answer).toContain(RESTARTED);
            expect((await x.box(id)).allocation).not.toBe(lost);
        };
        await x.say(id, "RUN echo mine > kept.txt");
        const first = (await x.box(id)).allocation;
        await x.stack.provider.simulateAllocationLost(first);
        expect(await x.say(id, "RUN cat kept.txt")).toContain(CALL_WAS_CUT);
        await goesOn(first);
        const second = (await x.box(id)).allocation;
        x.faults.invoke = async (call, run) => {
            if (call.name !== "read_bash") return run();
            await x.stack.provider.simulateAllocationLost(call.ref.allocationId);
            throw fail("ALLOCATION_LOST", "The sandbox machine is gone.");
        };
        expect(await x.say(id, "RUN BG:sleep 60 ;; READ:")).toContain(CALL_GAVE_NO_RESULT);
        x.faults.invoke = null;
        await goesOn(second);
    }));

    it("is not released at first, and the Worker stops in between: the next Worker releases it", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        await x.say(id, "RUN echo one");
        const { allocation } = await x.box(id);
        let tries = 0;
        x.faults.stop = async () => { if (++tries <= 3) throw fail("RELEASE_UNCONFIRMED", "The pod is still there."); };
        await x.mgmt.deleteSession(id);
        await expect.poll(() => tries, { timeout: 60_000 }).toBeGreaterThan(0);
        await x.stack.restartWorker();
        await expect.poll(async () => (await x.query("SELECT compute_state FROM $S.tools_sandboxes"))[0].compute_state, { timeout: 120_000 }).toBe("deleted");
        expect(x.stack.provider.observedStops.map((r) => r.allocationId)).toEqual([allocation]);
    }));

    it("stops while the next message comes: the message waits for the stop, then runs in a new start", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        await x.say(id, "RUN echo one > kept.txt");
        let stopping = false;
        let goOn;
        const held = new Promise((open) => { goOn = open; });
        x.faults.stop = async () => { stopping = true; await held; };
        const { id: sandboxId, version, allocation } = await x.box(id);
        await x.stack.call("stopToolsSandboxCompute", { sandboxId, version });
        await expect.poll(() => stopping, { timeout: 20_000 }).toBe(true);
        const after = await x.seq(id);
        await x.send(id, "RUN cat kept.txt");
        await pause(2_000);
        expect((await x.box(id)).state).toBe("stopping");
        goOn();
        expect(await x.answer(id, after)).toContain("one");
        expect((await x.box(id)).allocation).not.toBe(allocation);
    }));
});

describe("a command whose connection breaks", () => {
    it("a request that never arrives does not run and says so; a lost answer and a break of one second still give the result; each command runs at most once", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        await x.say(id, "RUN true");
        const broken = () => fail("PROVIDER_UNAVAILABLE", "The connection broke.");
        x.faults.invoke = async (call, run) => {
            const command = String(call.arguments.command);
            if (command.includes("never")) throw broken();
            if (command.includes("answer-lost")) { await run(); throw broken(); }
            if (command.includes("cut-start")) {
                run().catch(() => {});
                await pause(300);
                x.faults.acquire = async () => { throw fail("PROVIDER_UNAVAILABLE", "No connection."); };
                setTimeout(() => { x.faults.acquire = null; }, 1_000);
                throw broken();
            }
            return run();
        };
        const log = (text) => `echo ${text} | tee -a runs.txt`;
        expect(await x.say(id, `RUN ${log("never")} ;; ${log("answer-lost")} ;; ${log("cut-start")}; sleep 3; ${log("cut-end")} ;; cat runs.txt`, 150_000))
            .toContain('"stdout":"answer-lost\\ncut-start\\ncut-end\\n"');
        const [, never, lost, cut] = await x.results(id);
        expect(never).not.toContain('"success":true');
        expect(lost).toContain("answer-lost");
        expect(cut).toContain("cut-end");
    }));

    it("the same request arrives twice, at the same moment and again after its end: the command runs once, and the agent gets one result", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        const answers = [];
        x.faults.invoke = async (_call, run) => {
            answers.push(...await Promise.all([run(), run()]), await run());
            return answers[0];
        };
        expect(await x.say(id, "RUN echo once | tee -a runs.txt; sleep 1")).toContain('"stdout":"once\\n"');
        expect(answers).toHaveLength(3);
        expect(new Set(answers.map((answer) => answer.result.pid)).size, "one process").toBe(1);
        x.faults.invoke = null;
        expect(await x.say(id, "RUN cat runs.txt")).toContain('"stdout":"once\\n"');
        expect(await x.results(id), "one result for each command").toHaveLength(2);
        expect(await x.calls(id)).toHaveLength(2);
    }));

    it("an old request arrives after a newer one: it does not run", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        let late;
        x.faults.invoke = async (call, run) => {
            if (!String(call.arguments.command).includes("old")) return run();
            // On its way in the network, so nobody can call it back.
            late = () => run(new AbortController().signal);
            throw fail("PROVIDER_UNAVAILABLE", "The connection broke.");
        };
        await x.say(id, "RUN echo old >> runs.txt ;; echo new >> runs.txt");
        await expect(late()).rejects.toMatchObject({ code: "CALL_CONFLICT" });
        expect(await x.say(id, "RUN cat runs.txt")).toContain('"stdout":"new\\n"');
    }));

    it("an old request arrives after a new Worker took the channel and ran a newer one: it does not run, and the agent knows that it did not start", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        let late;
        x.faults.invoke = async (call, run, signal) => {
            if (late || !String(call.arguments.command).includes("old")) return run();
            // On its way in the network, so nobody can call it back.
            late = () => run(new AbortController().signal);
            await new Promise((_done, reject) => signal.addEventListener("abort", () => reject(fail("PROVIDER_UNAVAILABLE", "The Worker stopped.")), { once: true }));
        };
        const after = await x.seq(id);
        await x.send(id, "RUN echo old >> runs.txt");
        await expect.poll(() => Boolean(late), { timeout: 30_000 }).toBe(true);
        await x.stack.restartWorker();
        expect(await x.answer(id, after, 150_000)).toContain("- bash, failed");
        expect(await x.say(id, "RUN echo new >> runs.txt; cat runs.txt")).toContain('"stdout":"new\\n"');
        await expect(late()).rejects.toMatchObject({ code: "STALE_EPOCH" });
        expect(await x.say(id, "RUN cat runs.txt")).toContain('"stdout":"new\\n"');
    }));
});

describe("a Shared sandbox", () => {
    const member = (x, sandboxId) => x.open({ toolsSandbox: { kind: "shared", sandboxId } });

    it("starts once when members on two Workers send their first command at the same moment", TIMEOUT, () => withStack(async (x) => {
        const second = await x.secondWorker();
        const { sandboxId } = await x.shared();
        const members = await Promise.all([1, 2, 3, 4, 5, 6].map(() => member(x, sandboxId)));
        x.faults.acquire = async (req) => { if (isStart(req)) await pause(1_000); };
        const answers = await Promise.all(members.map((id, i) => x.say(id, `RUN echo member-${i}`)));
        answers.forEach((answer, i) => expect(answer).toContain(`member-${i}`));
        expect(new Set(x.starts).size).toBe(1);
        const onSecond = members.filter((id) => second.sessionManager.sessions.has(id)).length;
        expect(onSecond > 0 && onSecond < members.length, `both Workers took part (${onSecond} of 6 on the second)`).toBe(true);
    }));

    it("goes on for one member while the other one ends", TIMEOUT, () => withStack(async (x) => {
        const { sandboxId } = await x.shared();
        const [leaves, works] = [await member(x, sandboxId), await member(x, sandboxId)];
        await x.say(leaves, "RUN echo hello");
        const after = await x.seq(works);
        await x.send(works, "RUN echo start; sleep 6; echo end");
        await running(x, works);
        await x.mgmt.deleteSession(leaves);
        expect(await x.answer(works, after)).toContain('"stdout":"start\\nend\\n"');
        expect(await x.say(works, "RUN echo again")).toContain("again");
        expect(new Set(x.starts).size).toBe(1);
    }));

    it("the Worker of one member stops during its command: that command runs once, and the other member notices nothing", TIMEOUT, () => withStack(async (x) => {
        const second = await x.secondWorker();
        const { sandboxId } = await x.shared();
        const members = await Promise.all([1, 2, 3, 4, 5, 6].map(() => member(x, sandboxId)));
        await Promise.all(members.map((id) => x.say(id, "RUN true")));
        const isOnSecond = (id) => second.sessionManager.sessions.has(id);
        const [moves, stays] = [members.find(isOnSecond), members.find((id) => !isOnSecond(id))];
        expect(moves && stays, "both Workers have a member").toBeTruthy();
        const after = [await x.seq(moves), await x.seq(stays)];
        await x.send(moves, "RUN echo moves >> runs.txt; sleep 8; echo moves-end");
        await x.send(stays, "RUN sleep 8; echo stays-end");
        await Promise.all([running(x, moves), running(x, stays)]);
        await second.stop();
        expect(await x.answer(stays, after[1])).toContain("stays-end");
        expect(await x.answer(moves, after[0], 150_000)).toContain("moves-end");
        expect(await x.say(moves, "RUN cat runs.txt")).toContain('"stdout":"moves\\n"');
        expect(await x.box(moves)).toMatchObject({ state: "running" });
    }, { abortInvokeOnSignal: true, keepRunningOnCancel: true }));

    it("the Worker process of one member is killed during its command: that command runs once, the turn goes on, and the other member notices nothing", { timeout: 300_000 }, () => withStack(async (x) => {
        const doomed = await forkScenarioWorker(x.stack, "doomed");
        try {
            const { sandboxId } = await x.shared();
            const members = await Promise.all([1, 2, 3, 4, 5, 6].map(() => member(x, sandboxId)));
            await Promise.all(members.map((id) => x.say(id, "RUN true")));
            const isHere = (id) => x.stack.worker.sessionManager.sessions.has(id);
            const [moves, stays] = [members.find((id) => !isHere(id)), members.find(isHere)];
            expect(moves && stays, "both Workers have a member").toBeTruthy();
            const after = [await x.seq(moves), await x.seq(stays)];
            await x.send(moves, "RUN echo moves >> runs.txt; sleep 8; echo moves-end");
            await x.send(stays, "RUN sleep 8; echo stays-end");
            await Promise.all([running(x, moves), running(x, stays)]);
            await expect.poll(() => fs.existsSync(path.join(x.stack.aliceSandboxDir, "runs.txt")), { timeout: 20_000 }).toBe(true);
            expect(await doomed.kill()).toBeNull();
            expect(await x.answer(stays, after[1])).toContain("stays-end");
            expect(await x.answer(moves, after[0], 200_000)).toContain("moves-end");
            expect(await x.say(moves, "RUN cat runs.txt")).toContain('"stdout":"moves\\n"');
            expect(await x.box(moves)).toMatchObject({ state: "running" });
            expect(new Set(x.starts).size).toBe(1);
        } finally {
            await doomed.kill();
        }
    }));

    it("is lost with two members inside: only the member with a command reads that it was cut, then both go on with their files", TIMEOUT, () => withStack(async (x) => {
        const { sandboxId } = await x.shared();
        const [works, idle] = [await member(x, sandboxId), await member(x, sandboxId)];
        await x.say(works, "RUN echo mine > kept.txt");
        await x.say(idle, "RUN echo hello");
        const after = await x.seq(works);
        await x.send(works, "RUN sleep 20");
        await running(x, works);
        await pause(500);
        const lost = (await x.box(works)).allocation;
        await x.stack.provider.simulateAllocationLost(lost);
        expect(await x.answer(works, after)).toContain(CALL_WAS_CUT);
        for (const id of [idle, works]) expect(await x.say(id, "RUN cat kept.txt")).toContain("mine");
        expect((await x.box(works)).allocation).not.toBe(lost);
    }));
});

describe("folders", () => {
    it("the work folder, the home folder, the shared folder or all three do not mount: no command runs, and once they are back the next message works", TIMEOUT, () => withStack(async (x) => {
        for (const broken of [["work"], ["home"], ["shared"], ["work", "home", "shared"]]) {
            const name = `project-${broken.join("-")}`;
            const file = path.join(x.folder(name), "made.txt");
            const id = await x.open({ workspace: { root: "shared", folder: name } });
            x.faults.acquire = async (req) => { if (isStart(req)) throw fail("PROVIDER_UNAVAILABLE", `Timed out waiting for sandbox compute to become ready (volume mount failed: ${broken.join(", ")})`); };
            expect(await x.say(id, "RUN echo made > made.txt")).toContain(`volume mount failed: ${broken.join(", ")}`);
            expect(fs.existsSync(file), "no command ran").toBe(false);
            x.faults.acquire = null;
            expect(await x.say(id, "RUN echo made > made.txt; cat made.txt")).toContain("made");
            expect(fs.existsSync(file)).toBe(true);
        }
    }));

    it("an optional folder is missing: the agent is told and works without it, and has it again when it is back", TIMEOUT, () => withStack(async (x) => {
        x.folder("project");
        const docs = x.folder("docs-folder");
        const id = await x.open({ workspace: { root: "shared", folder: "project", extra: { docs: { root: "shared", folder: "docs-folder", required: false } } } });
        fs.rmSync(docs, { recursive: true });
        const mounted = [];
        x.faults.acquire = async (req) => { if (isStart(req)) mounted.push(req.workspace.folders.map((folder) => folder.name)); };
        expect(await x.say(id, "RUN echo works")).toContain("works");
        expect(x.prompts.at(-1)).toMatch(/Extra folder ..docs.. .*is not available this turn/);
        x.folder("docs-folder");
        expect(await x.say(id, "RUN echo again")).toContain("again");
        expect(mounted.map((names) => names.includes("docs"))).toEqual([false, true]);
    }));
});
