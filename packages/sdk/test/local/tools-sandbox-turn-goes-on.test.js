/**
 * A worker stops while a sandboxed session works, and the turn starts again on the next worker. Nobody writes a message:
 * the model runs, and it first gets the list of what the earlier attempt already ran. Real workers, portal runtime and
 * Copilot CLI on PostgreSQL 16, with the model scripted. The commands really run, and only an order ends them: the end of a worker is none.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla StartModel
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_PROVIDER, FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { ManagedSession, ToolsSandboxProviderError } from "../../dist/index.js";
import { createWorkflow } from "../../src/workflow/service.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 240_000;
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const AGAIN = "Work in this session was interrupted.";
const bash = (command) => ({ name: "bash", args: { command, description: "scripted" } });
/** Writes its name when it starts and when it ends, so the file shows how often it ran. */
const slow = (name, seconds) => bash(`echo ${name}-start >> runs.txt; sleep ${seconds}; echo ${name}-end | tee -a runs.txt`);
const background = (shellId) => ({ name: "bash", args: { command: "sleep 600", description: "scripted", mode: "async", shellId } });
const tools = (...calls) => ({ tools: calls });
/** How often the portal got the end of each call that it saw start. */
const endsOf = (events) => events.filter((e) => e.eventType === "tool.execution_start").map(({ data }) =>
    events.filter((e) => e.eventType === "tool.execution_complete" && e.data.toolCallId === data.toolCallId).length);
const once = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; };
/** The block before the prompt, or "". */
const blockOf = (text) => /\[RECOVERED_MANAGED_TOOL_OUTCOMES\] Work in this session was[\s\S]*?\n\[\/RECOVERED_MANAGED_TOOL_OUTCOMES\]/.exec(text)?.[0] ?? "";
const callsIn = (text) => [...blockOf(text).matchAll(/^- (.*)\n {2}arguments: (.*)\n {2}result: (.*)$/gm)].map(([, facts, args, result]) => ({ facts, args, result }));

async function withStack(respond, body, options = {}) {
    const prompts = [];
    const commands = { hangs: false, beforeAcquire: null, beforeLookup: null };
    const stack = await startScenarioStack(getEnv(), {
        ...options, abortInvokeOnSignal: true, keepRunningOnCancel: () => commands.hangs, beforeAcquire: () => commands.beforeAcquire?.(), beforeLookup: () => commands.beforeLookup?.(),
        respond: (request, position) => {
            if (request.tools?.length && position.step === 0) prompts.push(position.lastUserText);
            return respond(position, request);
        },
    });
    const folder = path.join(stack.sharedRoot, "goes-on");
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "runs.txt");
    const runs = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);
    const reached = (line) => expect.poll(runs, { timeout: 60_000, message: `the command wrote ${line}` }).toContain(line);
    const create = async () => (await stack.call("createSession", {
        model: FIXTURE_QUALIFIED_MODEL, workspace: { root: "shared", folder: "goes-on" }, toolsSandbox: DEDICATED })).sessionId;
    const eventsOf = (sessionId) => stack.portal.transport.mgmt.getSessionEvents(sessionId, 0, 500);
    const said = async (sessionId) => (await eventsOf(sessionId)).filter((e) => e.eventType === "assistant.message").map((e) => e.data?.content).filter(Boolean);
    const query = async (sql, params) => (await stack.sqlPool.query(sql.replaceAll("$S", `"${getEnv().cmsSchema}"`), params)).rows;
    try {
        await body({ stack, prompts, runs, reached, create, eventsOf, said, query, commands });
    } finally {
        await stack.stop();
    }
}

/** Starts a Workflow with one agent step, whose answer goes to its end. */
async function startAgentStep(stack, create, said) {
    const parent = await create();
    await stack.call("sendMessage", { sessionId: parent, prompt: "Get ready." });
    await expect.poll(() => said(parent), { timeout: 60_000 }).toContain("ok");
    const { worker } = stack;
    const store = worker._catalog.workflowStore();
    const created = await createWorkflow({ catalog: worker._catalog, store, duroxideClient: stack.portal.transport.client._getDuroxideClient(),
        describeAgentTools: (...args) => worker.sessionManager.describeWorkflowAgentTools(...args) }, {
        workflowSessionId: randomUUID(), parentSessionId: parent, binding: await worker.sessionManager.captureWorkflowToolBinding(parent),
        yaml: JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "goes-on", version: "1.0.0" }, initial: "work",
            states: { work: { type: "agent", invoke: { prompt: "Do your call." }, session: "new", timeoutSeconds: 200, outcomes: ["next"],
                transition: { next: { next: "done", failure: "failed" } } },
            done: { type: "terminal", outcome: "succeeded", output: "${input}" }, failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" } } }),
        publish: true, actor: { kind: "agent", sessionId: parent }, operationId: "create", notifyParent: false, start: { inputs: {} },
        workspace: { workspace: { root: "shared", folder: "goes-on" }, defaults: null },
    });
    expect(created.receipt.valid, JSON.stringify(created.receipt.diagnostics)).toBe(true);
    return created.receipt.run;
}

describe("a turn of a sandboxed session goes on after a restart of the worker", () => {
    it("the model gets the finished call and the open one, and goes on; the portal gets the end of the open call", { timeout: TIMEOUT }, () => withStack((position) => {
        if (position.lastUserText.includes(AGAIN)) return { content: "WENT ON" };
        return [tools(bash("echo one | tee -a runs.txt")), tools(slow("two", 8))][position.step] ?? { content: "NOT INTERRUPTED" };
    }, async ({ stack, prompts, runs, reached, create, eventsOf, said }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Do both." });
        await reached("two-start");
        await stack.restartWorker();
        await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("WENT ON");

        expect(runs()).toEqual(["one", "two-start", "two-end"]);
        const [first, second] = callsIn(prompts.at(-1));
        expect(callsIn(prompts.at(-1))).toHaveLength(2);
        expect(first).toMatchObject({ facts: "bash, completed, exit code 0", args: expect.stringContaining("echo one") });
        expect(first.result).toContain("one");
        expect(second).toMatchObject({ facts: "bash, completed, exit code 0", args: expect.stringContaining("two-start") });
        expect(second.result).toContain("two-end");
        expect(prompts.at(-1).indexOf("Do both.")).toBeGreaterThan(prompts.at(-1).indexOf("[/RECOVERED_MANAGED_TOOL_OUTCOMES]"));

        const events = await eventsOf(sessionId);
        const started = events.filter((e) => e.eventType === "tool.execution_start").map((e) => e.data.toolCallId);
        const recovered = events.filter((e) => e.data?.recovered === true);
        expect(recovered.map((e) => [e.eventType, e.data.toolCallId, e.data.success])).toEqual([["tool.execution_complete", started[1], true]]);
        expect(events.filter((e) => e.eventType === "user.message").map((e) => e.data.content), "nobody wrote, and the block is not shown as a person's words").toEqual(["Do both."]);
        expect((await said(sessionId)).join()).not.toContain("Send a message to continue");
    }));

    it("the folder is refused for good at the restart: the person gets the reason, the command ends without a message, and the next turn knows its result", { timeout: TIMEOUT }, () => withStack((position) =>
        position.step === 0 && position.lastUserText.includes("Build it.") ? tools(slow("build", 600)) : { content: "WENT ON" }, async ({ stack, prompts, reached, create, said, query }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Build it." });
        await reached("build-start");
        const { workspaceProvider } = stack;
        const describeForSandbox = workspaceProvider.describeForSandbox;
        const refusal = { ok: false, retryable: false, code: "WORKSPACE_FORBIDDEN", message: "Your account cannot use this folder." };
        await stack.restartWorker({ whileDown: () => { workspaceProvider.describeForSandbox = async () => refusal; } });
        await expect.poll(async () => (await said(sessionId)).join(), { timeout: 60_000 }).toContain(refusal.message);
        const commands = () => query("SELECT status, job_tree_state AS tree, cancel_requested_at IS NOT NULL AS ordered FROM $S.managed_tool_calls WHERE session_id = $1", [sessionId]);
        // The clean-up ends the command, and the sandbox says how it ended.
        await expect.poll(commands, { timeout: 30_000 }).toEqual([{ status: "completed", tree: "exited", ordered: true }]);
        expect(await query("SELECT * FROM $S.checkout_writer_leases WHERE session_id = $1", [sessionId]), "its folder is free").toEqual([]);

        workspaceProvider.describeForSandbox = describeForSandbox;
        await stack.call("sendMessage", { sessionId, prompt: "And now?" });
        await expect.poll(() => said(sessionId), { timeout: 60_000 }).toContain("WENT ON");
        expect(callsIn(prompts.at(-1))).toEqual([{ facts: expect.stringMatching(/^bash, completed/), args: expect.stringContaining("build-start"), result: expect.any(String) }]);
        await stack.call("sendMessage", { sessionId, prompt: "Thank you." });
        await expect.poll(() => prompts.at(-1), { timeout: 60_000 }).toContain("Thank you.");
        expect(blockOf(prompts.at(-1))).toBe("");
    }));

    it("a turn starts again and its model refuses it for good: the next turn knows what it ran, once, and a session on the worker gets no list", { timeout: TIMEOUT }, () => withStack((position) => {
        if (!position.lastUserText.includes("Build it.")) return { content: "WENT ON" };
        return position.step === 0 && !position.lastUserText.includes(AGAIN) ? tools(bash("echo build | tee -a runs.txt; sleep 6")) : { httpStatus: 401, message: "not allowed" };
    }, async ({ stack, prompts, runs, reached, create, eventsOf }) => {
        const onWorker = (await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, workspace: { root: "shared", folder: "goes-on" } })).sessionId;
        const failed = (sessionId) => expect.poll(async () => (await eventsOf(sessionId)).some((e) => e.eventType === "session.error"), { timeout: 90_000 }).toBe(true);
        const next = async (sessionId, prompt) => {
            await stack.call("sendMessage", { sessionId, prompt });
            await expect.poll(() => prompts.at(-1), { timeout: 60_000 }).toContain(prompt);
            return prompts.at(-1);
        };
        await stack.call("sendMessage", { sessionId: onWorker, prompt: "Build it." });
        await failed(onWorker);
        expect(await next(onWorker, "And now, worker?")).not.toContain("RECOVERED_MANAGED_TOOL_OUTCOMES");

        fs.rmSync(path.join(stack.sharedRoot, "goes-on", "runs.txt"));
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Build it." });
        await reached("build");
        await stack.restartWorker();
        await failed(sessionId);
        expect(callsIn(await next(sessionId, "And now?"))).toEqual([{ facts: "bash, completed, exit code 0", args: expect.stringContaining("echo build"), result: expect.stringContaining("build") }]);
        expect(blockOf(await next(sessionId, "Thank you."))).toBe("");
        expect(runs()).toEqual(["build"]);
    }));

    it("a second restart in the same turn, between two calls: the list has the calls of both attempts, also those of a sub-agent", { timeout: TIMEOUT }, () => {
        const held = [once(), once()];
        const release = once();
        const hold = async (i) => { held[i].open(); await release.promise; return { content: "too late" }; };
        return withStack((position) => {
            if (position.lastUserText.startsWith("CHILD")) return position.step === 0 ? tools(bash("echo child | tee -a runs.txt")) : { content: "child done" };
            const known = callsIn(position.lastUserText).length;
            if (known === 2) return { content: "ALL KNOWN" };
            if (known === 1) return position.step === 0 ? tools(bash("echo parent | tee -a runs.txt")) : hold(1);
            return position.step === 0
                ? tools({ name: "task", args: { agent_type: "swarm-task", name: "helper", description: "d", prompt: "CHILD: do your part", mode: "sync" } }) : hold(0);
        }, async ({ stack, prompts, runs, create, said }) => {
            try {
                const sessionId = await create();
                await stack.call("sendMessage", { sessionId, prompt: "Do it with help." });
                for (const { promise } of held) {
                    await promise;
                    await stack.restartWorker();
                }
                await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("ALL KNOWN");
                expect(callsIn(prompts.at(-1)).map((c) => c.args.match(/echo (\w+)/)[1])).toEqual(["child", "parent"]);
                expect(runs()).toEqual(["child", "parent"]);
            } finally { release.open(); }
        });
    });

    it("a turn failed for good, and a Stop ends the next one, which knew it: its conversation is not saved, so the turn after it gets the list, too", { timeout: TIMEOUT }, () => {
        const second = once(), release = once(), asked = [];
        return withStack(async (position, request) => {
            if (position.lastUserText.includes("Build it.")) return position.step === 0 && !position.lastUserText.includes(AGAIN) ? tools(bash("echo build | tee -a runs.txt; sleep 4")) : { content: "BUILT" };
            asked.push(JSON.stringify(request.messages));
            if (position.lastUserText.includes("And now?")) { second.open(); await release.promise; }
            return { content: "WENT ON" };
        }, async ({ stack, prompts, reached, create, eventsOf, said }) => {
            const store = path.join(getEnv().baseDir, "session-store");
            try {
                const sessionId = await create();
                const has = (eventType) => expect.poll(async () => (await eventsOf(sessionId)).some((e) => e.eventType === eventType), { timeout: 120_000 }).toBe(true);
                await stack.call("sendMessage", { sessionId, prompt: "Build it." });
                await reached("build");
                // The conversation cannot be saved, so each attempt is lost after its model ran.
                fs.renameSync(store, `${store}-away`);
                fs.writeFileSync(store, "");
                await has("session.error");
                fs.rmSync(store);
                fs.renameSync(`${store}-away`, store);
                await stack.call("sendMessage", { sessionId, prompt: "And now?" });
                await second.promise;
                expect(callsIn(prompts.at(-1))).toHaveLength(1);
                await stack.call("stopSessionTurn", { sessionId, reason: "enough" });
                await has("session.turn_stopped");
                await stack.call("sendMessage", { sessionId, prompt: "Go on." });
                await expect.poll(() => said(sessionId), { timeout: 60_000 }).toContain("WENT ON");
                expect(asked.at(-1)).not.toContain("And now?");
                expect(callsIn(prompts.at(-1))).toEqual([{ facts: "bash, completed, exit code 0", args: expect.stringContaining("echo build"), result: expect.stringContaining("build") }]);
            } finally { release.open(); }
        });
    });

    it("a held message whose turn failed for good comes with the next message: a turn of its own that knows what already ran, and its Stop leaves the old server alone", { timeout: TIMEOUT }, () => {
        const second = once(), release = once();
        return withStack(async ({ lastUserText, step }) => {
            if (!lastUserText.includes("And now?")) return [tools(background("server")), tools(bash("echo deployed | tee -a runs.txt"))][lastUserText.includes(AGAIN) ? 2 : step] ?? { content: "DEPLOYED" };
            if (step === 0) return tools(bash("echo second | tee -a runs.txt"));
            second.open();
            await release.promise;
            return { content: "too late" };
        }, async ({ stack, prompts, runs, create, eventsOf, query }) => {
            const store = path.join(getEnv().baseDir, "session-store");
            const hold = (more) => stack.portal.transport.mgmt.setProviderHold({ isAdmin: true, principal: { provider: "test", subject: "admin" } }, { provider: FIXTURE_PROVIDER, ...more });
            const has = (sessionId, test) => expect.poll(async () => (await eventsOf(sessionId)).some(test), { timeout: 90_000 }).toBe(true);
            const calls = (sessionId) => query("SELECT turn_id, job_tree_state, cancel_requested_at FROM $S.managed_tool_calls WHERE session_id = $1 ORDER BY created_at", [sessionId]);
            try {
                const sessionId = await create();
                await hold();
                await stack.call("sendMessage", { sessionId, prompt: "Deploy the site." });
                await has(sessionId, (e) => e.eventType === "user.message" && e.data?.budgetQueued === true);
                // The conversation cannot be saved, so each attempt is lost after its model ran.
                fs.renameSync(store, `${store}-away`);
                fs.writeFileSync(store, "");
                await hold({ release: true });
                await has(sessionId, (e) => e.eventType === "session.error" && e.data?.retriesExhausted === true);
                fs.rmSync(store);
                fs.renameSync(`${store}-away`, store);

                await stack.call("sendMessage", { sessionId, prompt: "And now?" });
                await second.promise;
                expect(prompts.at(-1)).toContain("Deploy the site.");
                expect(callsIn(prompts.at(-1))).toHaveLength(2);
                await stack.call("stopSessionTurn", { sessionId, reason: "enough" });
                await has(sessionId, (e) => e.eventType === "session.turn_stopped");
                const [server, deploy, last] = await calls(sessionId);
                expect(deploy.turn_id).toBe(server.turn_id);
                expect(last.turn_id).not.toBe(server.turn_id);
                expect([server.job_tree_state, server.cancel_requested_at]).toEqual(["running", null]);
                expect(runs()).toEqual(["deployed", "second"]);
            } finally { release.open(); }
        });
    });

    it("a model service that counts its call ids: the calls of the next attempt are new ones, and they run", { timeout: TIMEOUT }, () => {
        const held = once(), release = once();
        const counted = (n, command) => tools({ ...bash(command), id: `call_${n}` });
        return withStack(async ({ lastUserText, step, toolResults }) => {
            const again = lastUserText.includes(AGAIN);
            if (again) return step < 2 ? counted(step, `echo again-${step} | tee -a runs.txt`) : { content: `END ${toolResults.join()}` };
            if (step < 2) return counted(step, `echo first-${step} | tee -a runs.txt`);
            held.open();
            await release.promise;
            return { content: "too late" };
        }, async ({ stack, runs, create, said, query }) => {
            try {
                const sessionId = await create();
                await stack.call("sendMessage", { sessionId, prompt: "Do four things." });
                await held.promise;
                await stack.restartWorker();
                await expect.poll(async () => (await said(sessionId)).at(-1), { timeout: 90_000 }).toMatch(/^END .*again-1/);
                expect(runs()).toEqual(["first-0", "first-1", "again-0", "again-1"]);
                const calls = await query("SELECT turn_id, source_call_id FROM $S.managed_tool_calls WHERE session_id = $1 ORDER BY created_at", [sessionId]);
                expect(calls.map((call) => call.source_call_id)).toEqual(["call_0", "call_1", "call_0", "call_1"]);
                expect(new Set(calls.map((call) => call.turn_id)).size).toBe(1);
            } finally { release.open(); }
        });
    });

    it("a command of 100 seconds and two restarts: the turn waits without an error and goes on; other turns and scripts are not in the list", { timeout: 300_000 }, () => withStack((position) => {
        if (position.lastUserText.includes(AGAIN)) return { content: "WENT ON" };
        if (position.lastUserText.includes("First.")) return position.step === 0 ? tools(bash("echo zero | tee -a runs.txt")) : { content: "ok" };
        return [tools(bash("echo one | tee -a runs.txt")), tools(slow("two", 100))][position.step] ?? { content: "NOT INTERRUPTED" };
    }, async ({ stack, prompts, runs, reached, create, eventsOf, said, query }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "First." });
        await expect.poll(() => said(sessionId), { timeout: 60_000 }).toContain("ok");
        await stack.call("sendMessage", { sessionId, prompt: "Do both." });
        await reached("two-start");
        const waits = async (acquires) => expect.poll(() => stack.provider.observedAcquires.length, { timeout: 60_000, message: "the next worker looks at the call" }).toBeGreaterThan(acquires);
        const before = stack.provider.observedAcquires.length;
        await stack.restartWorker();
        await waits(before);
        const second = stack.provider.observedAcquires.length;
        await stack.restartWorker();
        await waits(second);
        expect(runs(), "both workers looked while the command still ran").not.toContain("two-end");
        await expect.poll(() => said(sessionId), { timeout: 180_000 }).toContain("WENT ON");
        expect(runs()).toEqual(["zero", "one", "two-start", "two-end"]);
        expect(callsIn(prompts.at(-1)).map((c) => c.args.match(/echo ([\w-]+)/)[1])).toEqual(["one", "two-start"]);
        expect(await query(`SELECT error_message FROM $S.session_turn_metrics WHERE session_id = $1 AND result_type = 'error'`, [sessionId])).toEqual([]);

        // The query itself: the call of a script has no turn, and a list is cut at its limit.
        const rows = await query(`SELECT * FROM $S.managed_tool_calls WHERE session_id = $1 ORDER BY created_at`, [sessionId]);
        expect(rows.map((row) => row.turn_id === rows[1].turn_id), "one name for all attempts of a turn").toEqual([false, true, true]);
        const [, row] = rows;
        const columns = Object.keys(row).filter((name) => !["call_id", "turn_id", "created_at"].includes(name)).join(", ");
        const copy = (id, turn) => query(`INSERT INTO $S.managed_tool_calls (call_id, turn_id, created_at, ${columns})
            SELECT $1, $2, clock_timestamp(), ${columns} FROM $S.managed_tool_calls WHERE session_id = $3 AND call_id = $4`, [id, turn, sessionId, row.call_id]);
        await copy("wf:1.1:x", null);
        for (let i = 0; i < 25; i += 1) await copy(`t:0.1:n${String(i).padStart(2, "0")}`, row.turn_id);
        const listed = await stack.worker._catalog.listManagedToolCallsOfTurns({ sandboxId: row.sandbox_id, lifetimeId: row.lifetime_id, turnIds: [row.turn_id], limit: 20 });
        expect(listed.total).toBe(27);
        expect(listed.calls.map((c) => c.callId)).toEqual(Array.from({ length: 20 }, (_, i) => `t:0.1:n${String(i + 5).padStart(2, "0")}`));
        expect((await eventsOf(sessionId)).filter((e) => e.eventType === "user.message")).toHaveLength(2);
    }));

    for (const [when, early] of [["while the next worker waits for the command", false], ["while no worker runs", true]]) {
        it(`a Stop ${when} ends the command, and the next message starts at once`, { timeout: TIMEOUT }, () => withStack((position) => {
            if (position.lastUserText.includes("Next.")) return { content: "HERE" };
            if (position.lastUserText.includes("Before.")) return position.step === 0 ? tools(background("earlier")) : { content: "ok" };
            return [tools(background("server")), tools(slow("long", 200))][position.step] ?? { content: "NOT STOPPED" };
        }, async ({ stack, prompts, runs, reached, create, eventsOf, said, query, commands }) => {
            const sessionId = await create();
            await stack.call("sendMessage", { sessionId, prompt: "Before." });
            await expect.poll(() => said(sessionId), { timeout: 60_000 }).toContain("ok");
            await stack.call("sendMessage", { sessionId, prompt: "Do it." });
            await reached("long-start");
            const stop = async () => {
                await stack.call("stopSessionTurn", { sessionId, reason: "enough" });
            };
            const before = stack.provider.observedAcquires.length;
            await (early ? stack.restartWorker({ whileDown: stop }) : stack.restartWorker());
            if (!early) {
                await expect.poll(() => stack.provider.observedAcquires.length, { timeout: 60_000 }).toBeGreaterThan(before);
                await stop();
            }
            // The open command and the background command of this turn end. That of the turn before goes on.
            const rows = async () => (await query(`SELECT status, exit_code, job_tree_state FROM $S.managed_tool_calls
                WHERE session_id = $1 ORDER BY created_at`, [sessionId])).map((row) => Object.values(row));
            await expect.poll(rows, { timeout: 60_000 }).toEqual([
                ["completed", 0, "running"], ["completed", 0, "exited"], ["completed", 137, "exited"]]);
            const sent = Date.now();
            await stack.call("sendMessage", { sessionId, prompt: "Next." });
            await expect.poll(() => said(sessionId), { timeout: 30_000 }).toContain("HERE");
            expect(Date.now() - sent).toBeLessThan(20_000);
            expect(runs()).toEqual(["long-start"]);
            expect(prompts.filter((text) => text.includes("Do it.")), "the stopped turn did not start the model again").toHaveLength(1);
            const events = await eventsOf(sessionId);
            const started = events.filter((e) => e.eventType === "tool.execution_start").at(-1).data.toolCallId;
            await expect.poll(async () => (await eventsOf(sessionId)).filter((e) => e.data?.recovered === true).map((e) => e.data.toolCallId), { timeout: 10_000 }).toEqual([started]);
        }));
    }

    it("a Stop while the model waits for its command: the command and a background command end, and the portal gets one end for each call", { timeout: TIMEOUT }, () => withStack((position) => {
        if (position.lastUserText.includes("Next.")) return { content: "HERE" };
        return [tools(background("server")), tools(slow("long", 200))][position.step] ?? { content: "NOT STOPPED" };
    }, async ({ stack, reached, create, eventsOf, said, query, commands }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Do it." });
        await reached("long-start");
        await stack.call("stopSessionTurn", { sessionId, reason: "enough" });
        await stack.call("sendMessage", { sessionId, prompt: "Next." });
        await expect.poll(() => said(sessionId), { timeout: 30_000 }).toContain("HERE");
        const rows = await query("SELECT job_tree_state FROM $S.managed_tool_calls WHERE session_id = $1", [sessionId]);
        expect(rows.map((row) => row.job_tree_state)).toEqual(["exited", "exited"]);
        const of = async (type) => (await eventsOf(sessionId)).filter((e) => e.eventType === type).map((e) => e.data.toolCallId).sort();
        expect(await of("tool.execution_complete")).toEqual(await of("tool.execution_start"));
    }));

    it("the model service counts its call ids anew for each prompt: a call after a correction, and one after a message in the turn, are new ones", { timeout: TIMEOUT }, () => {
        const held = once(), release = once();
        const counted = (command) => tools({ ...bash(command), id: "call_0" });
        return withStack(async ({ lastUserText, step }) => {
            if (lastUserText.includes("Tool-call protocol error")) {
                if (step === 0) return counted("echo corrected >> runs.txt");
                held.open();
                await release.promise;
                return { content: "waited" };
            }
            if (lastUserText.includes("One more thing.")) return step === 0 ? counted("echo steered >> runs.txt") : { content: "ALL DONE" };
            return step === 0 ? counted("echo first >> runs.txt") : { content: '<invoke name="bash"><parameter name="command">echo corrected</parameter></invoke>' };
        }, async ({ stack, runs, create, said, query, eventsOf }) => {
            const sessionId = await create();
            await stack.call("sendMessage", { sessionId, prompt: "Do your work." });
            await held.promise;
            await stack.call("steerSessionTurn", { sessionId, options: { text: "One more thing.", requestId: "more" } }).finally(release.open);
            await expect.poll(async () => (await said(sessionId)).at(-1), { timeout: 60_000 }).toBe("ALL DONE");
            expect(runs()).toEqual(["first", "corrected", "steered"]);
            expect((await query("SELECT source_call_id FROM $S.managed_tool_calls WHERE session_id = $1", [sessionId])).map((call) => call.source_call_id)).toEqual(["call_0", "call_0", "call_0"]);
            expect((await eventsOf(sessionId)).filter((e) => e.eventType === "session.turn_started"), "it was one turn").toHaveLength(1);
        });
    });

    it.each([["worked", "", ["work-start", "work-end"], 0], ["worked, and 21 calls after it", "", ["work-start", "work-end"], 21], ["failed", "; exit 3", ["work-start", "work-end", "work-start", "work-end"], 0]])(
        "a turn that must use a tool starts again after a call of it that %s: the tool is asked for again only if it failed", { timeout: TIMEOUT }, (_what, end, expected, more) => {
            const held = once(), release = once();
            const work = () => tools(bash(`echo work-start >> runs.txt; echo work-end >> runs.txt${end}`));
            return withStack(async ({ lastUserText, step }) => {
                // The next attempt only answers. Whoever asks it for the tool again gets the call again.
                if (lastUserText.includes("Required-tool contract violation")) return step === 0 ? work() : { content: "DONE" };
                if (lastUserText.includes(AGAIN)) return { content: "DONE" };
                if (step === 0) return work();
                if (step === 1 && more > 0) return tools(...Array.from({ length: more }, () => bash("exit 4")));
                held.open();
                await release.promise;
                return { content: "too late" };
            }, async ({ stack, prompts, runs, create, said }) => {
                try {
                    const sessionId = await create();
                    const session = await stack.portal.transport.client.resumeSession(sessionId);
                    await session.send("Do the work.", { requiredTool: "bash" });
                    await held.promise;
                    await stack.restartWorker();
                    await expect.poll(async () => (await said(sessionId)).at(-1), { timeout: 90_000 }).toBe("DONE");
                    expect(runs()).toEqual(expected);
                    expect(prompts.find((text) => text.includes(AGAIN)).includes('MUST invoke the tool "bash"')).toBe(end !== "");
                } finally { release.open(); }
            });
        });

    it("the conversation is damaged and starts anew in the same attempt: the calls of the second run are new ones, and it knows the first", { timeout: TIMEOUT }, () => {
        const damaged = { httpStatus: 400, message: "An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. The following tool_call_ids did not have response messages: call_0" };
        const counted = (command) => tools({ ...bash(command), id: "call_0" });
        return withStack(({ lastUserText, step }) => (lastUserText.includes(AGAIN)
            ? (step === 0 ? counted("echo again >> runs.txt") : { content: "WENT ON" })
            : step === 0 ? counted("echo first >> runs.txt") : damaged),
        async ({ stack, prompts, runs, create, said, eventsOf, query }) => {
            const sessionId = await create();
            await stack.call("sendMessage", { sessionId, prompt: "Do two things." });
            await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("WENT ON");
            expect(runs()).toEqual(["first", "again"]);
            expect(callsIn(prompts.at(-1))).toHaveLength(1);
            expect((await query("SELECT source_call_id FROM $S.managed_tool_calls WHERE session_id = $1", [sessionId])).map((call) => call.source_call_id)).toEqual(["call_0", "call_0"]);
            expect((await eventsOf(sessionId)).filter((e) => e.eventType === "session.turn_started")).toHaveLength(1);
        });
    });

    it("the note about a restarted sandbox comes until a turn that has it is saved, also after a Stop and after the end of its worker", { timeout: TIMEOUT }, () => {
        const NOTE = "Sandbox compute restarted", answers = {}, held = {}, release = once();
        return withStack(async ({ lastUserText, step, toolResults }) => {
            const turn = /Step (\w+)/.exec(lastUserText)[1] + (lastUserText.includes(AGAIN) ? "-again" : "");
            if (step === 0) return tools(bash(`echo ${turn} >> runs.txt`));
            answers[turn] = toolResults.join();
            if (held[turn]) { held[turn].open(); await release.promise; }
            return { content: `END ${turn}` };
        }, async ({ stack, prompts, create, said, query }) => {
            try {
                const sessionId = await create();
                const send = (prompt) => stack.call("sendMessage", { sessionId, prompt });
                const ends = (turn) => expect.poll(async () => (await said(sessionId)).at(-1), { timeout: 60_000 }).toBe(`END ${turn}`);
                await send("Step one");
                await ends("one");
                const box = async () => (await query("SELECT sandbox_id, compute_state, version::int FROM $S.tools_sandboxes"))[0];
                const { sandbox_id: sandboxId, version } = await box();
                await stack.call("stopToolsSandboxCompute", { sandboxId, version });
                await expect.poll(async () => (await box()).compute_state, { timeout: 30_000 }).toBe("stopped");

                held.two = once();
                await send("Step two");
                await held.two.promise;
                await stack.call("stopSessionTurn", { sessionId, reason: "enough" });
                held.three = once();
                await send("Step three");
                await held.three.promise;
                await stack.restartWorker();
                await ends("three-again");
                await send("Step four");
                await ends("four");
                expect(Object.entries(answers).filter(([, text]) => text.includes(NOTE)).map(([turn]) => turn)).toEqual(["two", "three", "three-again"]);
                expect(prompts.filter((text) => text.includes("The sandbox was restarted"))).toEqual([expect.stringContaining("Step three")]);
            } finally { release.open(); }
        });
    });

    it("a command that did not start before the restart never runs by itself: the model reads it, and gives the order again", { timeout: TIMEOUT }, () => {
        let lost = 0;
        const lostOne = once();
        return withStack((position) => {
            if (position.lastUserText.includes(AGAIN) && position.step > 0) return { content: "WENT ON" };
            return position.step === 0 ? tools(bash("echo one | tee -a runs.txt")) : { content: "NOT INTERRUPTED" };
        }, async ({ stack, prompts, runs, create, said, query }) => {
            const sessionId = await create();
            await stack.call("sendMessage", { sessionId, prompt: "Do it." });
            await lostOne.promise;
            await stack.restartWorker();
            await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("WENT ON");
            const [call] = callsIn(prompts.at(-1));
            expect(call.facts).toBe("bash, failed");
            expect(call.result).toContain("This call did not start, so nothing of it ran. If it is still needed, run it again.");
            expect(runs(), "only the order of the model ran").toEqual(["one"]);
            expect((await query("SELECT status FROM $S.managed_tool_calls WHERE session_id = $1 ORDER BY created_at", [sessionId])).map((row) => row.status)).toEqual(["failed", "completed"]);
        }, { losesRequest: () => {
            if ((lost += 1) > 1) return false;
            lostOne.open();
            return true;
        } });
    });

    it("the next worker does not reach the sandbox at first: the same attempt of the turn waits for it, and goes on", { timeout: TIMEOUT }, () => withStack((position) =>
        (position.lastUserText.includes(AGAIN) ? { content: "WENT ON" } : position.step === 0 ? tools(slow("first", 8)) : { content: "NOT INTERRUPTED" }),
    async ({ stack, prompts, runs, reached, create, said, query, commands }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Do it." });
        await reached("first-start");
        await stack.restartWorker({ whileDown: () => {
            commands.beforeAcquire = async () => {
                commands.beforeAcquire = null;
                throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "no answer" });
            };
        } });
        await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("WENT ON");
        expect(callsIn(prompts.at(-1))[0].facts).toBe("bash, completed, exit code 0");
        expect(runs()).toEqual(["first-start", "first-end"]);
        expect(await query("SELECT error_message FROM $S.session_turn_metrics WHERE session_id = $1 AND result_type = 'error'", [sessionId])).toEqual([]);
    }));

    it("the wait for a command is part of the time limit of the turn: at the limit the command ends, and the turn goes on", { timeout: TIMEOUT }, () => withStack((position) =>
        (position.lastUserText.includes(AGAIN) ? { content: "WENT ON" } : position.step === 0 ? tools(slow("long", 200)) : { content: "NOT INTERRUPTED" }),
    async ({ stack, prompts, runs, reached, create, said, query, eventsOf, commands }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Do it." });
        await reached("long-start");
        await stack.restartWorker();
        await expect.poll(() => said(sessionId), { timeout: 120_000 }).toContain("WENT ON");
        const [call] = callsIn(prompts.at(-1));
        expect(call.facts).toBe("bash, completed, exit code 137");
        expect(runs()).toEqual(["long-start"]);
        const failed = await query("SELECT error_message, duration_ms FROM $S.session_turn_metrics WHERE session_id = $1 AND result_type = 'error'", [sessionId]);
        expect(failed.map((turn) => turn.error_message)).toEqual([expect.stringContaining("taking too long")]);
        expect(Number(failed[0].duration_ms)).toBeLessThan(25_000);
        const unsaved = (await eventsOf(sessionId)).filter((e) => e.eventType === "session.snapshot_unpublished").map((e) => e.data.reason);
        expect(unsaved, "it was the first turn, and its model did not run").toEqual(["not_run"]);
        expect(endsOf(await eventsOf(sessionId)), "the portal gets the end of the call once").toEqual([1]);
    }, { turnTimeoutMs: 15_000 }));

    it("the time limit strikes while the sandbox is away: the end of the command is written down, and comes when the sandbox is back", { timeout: TIMEOUT }, () => withStack((position) =>
        (position.lastUserText.includes(AGAIN) ? { content: "WENT ON" } : position.step === 0 ? tools(slow("long", 200)) : { content: "NOT INTERRUPTED" }),
    async ({ stack, prompts, runs, reached, create, said, query, commands }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Do it." });
        await reached("long-start");
        const marks = async () => (await query("SELECT cancel_requested_at IS NOT NULL AS marked FROM $S.managed_tool_calls WHERE session_id = $1", [sessionId])).map((row) => row.marked);
        await stack.restartWorker({ whileDown: async () => {
            commands.beforeAcquire = async () => { throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "no answer" }); };
        } });
        await expect.poll(marks, { timeout: 60_000 }).toEqual([true]);
        expect(runs()).toEqual(["long-start"]);
        await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("WENT ON");
        commands.beforeAcquire = null;
        // Nobody waits for it after the time limit, so the model reads that it may still run, and the pass ends it.
        expect(callsIn(prompts.at(-1)).map((call) => call.facts)).toEqual(["bash, cancelled"]);
        await expect.poll(async () => (await query("SELECT job_tree_state FROM $S.managed_tool_calls WHERE session_id = $1", [sessionId])).map((row) => row.job_tree_state), { timeout: 60_000 }).toEqual(["exited"]);
    }, { turnTimeoutMs: 15_000 }));

    it("the time limit strikes while the model waits for its command: the command ends, the turn goes on, and the portal gets the end once", { timeout: TIMEOUT }, () => withStack((position) =>
        (position.lastUserText.includes(AGAIN) ? { content: "WENT ON" } : position.step === 0 ? tools(slow("long", 200)) : { content: "NOT INTERRUPTED" }),
    async ({ stack, prompts, runs, create, said, eventsOf, commands }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Do it." });
        await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("WENT ON");
        expect(callsIn(prompts.at(-1)).map((call) => call.facts)).toEqual(["bash, completed, exit code 137"]);
        expect(runs()).toEqual(["long-start"]);
        expect(endsOf(await eventsOf(sessionId))).toEqual([1]);
    }, { turnTimeoutMs: 15_000 }));

    it("the time limit strikes while a command waits for its sandbox: the command is not sent, also when the sandbox is ready before the turn has ended", { timeout: TIMEOUT }, () => {
        const ready = once();
        const { endTurnShellsAfterLoss } = ManagedSession.prototype;
        // The turn is over, and has not ended yet.
        ManagedSession.prototype.endTurnShellsAfterLoss = async function (...args) {
            ManagedSession.prototype.endTurnShellsAfterLoss = endTurnShellsAfterLoss;
            ready.open();
            await new Promise((resolve) => setTimeout(resolve, 3_000));
            return endTurnShellsAfterLoss.apply(this, args);
        };
        const sent = [];
        return withStack((position) => (position.step === 0 ? tools(bash("echo sent | tee -a runs.txt")) : { content: "DONE" }), async ({ stack, runs, create, said, query, commands }) => {
            commands.beforeAcquire = async () => {
                commands.beforeAcquire = null;
                await ready.promise;
            };
            const sessionId = await create();
            await stack.call("sendMessage", { sessionId, prompt: "Do it." });
            await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("DONE");
            await expect.poll(async () => (await query("SELECT result_type FROM $S.session_turn_metrics WHERE session_id = $1 ORDER BY started_at", [sessionId]))
                .map((turn) => turn.result_type), { timeout: 10_000 }).toEqual(["error", "completed"]);
            expect(sent, "only the next attempt sends its command").toHaveLength(1);
            expect(runs()).toEqual(["sent"]);
        }, { turnTimeoutMs: 15_000, losesRequest: (call) => { sent.push(call.callId); return false; } });
    });

    it("the time of a turn is over when the sandbox answers at last: its model does not run, and the next attempt goes on", { timeout: TIMEOUT }, () => withStack((position) =>
        (position.lastUserText.includes(AGAIN) ? { content: "WENT ON" } : position.step === 0 ? tools(slow("first", 8)) : { content: "NOT INTERRUPTED" }),
    async ({ stack, prompts, runs, reached, create, said, query, eventsOf, commands }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Do it." });
        await reached("first-start");
        await stack.restartWorker({ whileDown: () => {
            commands.beforeLookup = async () => {
                commands.beforeLookup = null;
                await new Promise((resolve) => setTimeout(resolve, 17_000));
            };
        } });
        await expect.poll(() => said(sessionId), { timeout: 120_000 }).toContain("WENT ON");
        expect(prompts, "one model run before the restart, and one after the time was over").toHaveLength(2);
        expect((await eventsOf(sessionId)).filter((e) => e.eventType === "session.snapshot_unpublished").map((e) => e.data.reason), "that attempt did not start its model").toEqual(["not_run"]);
        expect(callsIn(prompts.at(-1))[0].facts).toBe("bash, completed, exit code 0");
        expect(runs()).toEqual(["first-start", "first-end"]);
        expect((await query("SELECT error_message FROM $S.session_turn_metrics WHERE session_id = $1 AND result_type = 'error'", [sessionId])).map((turn) => turn.error_message))
            .toEqual([expect.stringContaining("taking too long")]);
        expect(endsOf(await eventsOf(sessionId))).toEqual([1]);
    }, { turnTimeoutMs: 15_000 }));

    it("the time of a turn is over between its last look and its prompt: the prompt is not sent, and the next attempt goes on", { timeout: TIMEOUT }, () => withStack((position) =>
        (position.lastUserText.includes(AGAIN) ? { content: "WENT ON" } : position.step === 0 ? tools(slow("first", 8)) : { content: "NOT INTERRUPTED" }),
    async ({ stack, prompts, reached, create, said, eventsOf }) => {
        const sessionId = await create();
        await stack.call("sendMessage", { sessionId, prompt: "Do it." });
        await reached("first-start");
        const catalog = Object.getPrototypeOf(stack.worker._catalog);
        const list = catalog.listManagedToolCallsOfTurns;
        catalog.listManagedToolCallsOfTurns = async function (...args) {
            catalog.listManagedToolCallsOfTurns = list;
            await new Promise((resolve) => setTimeout(resolve, 17_000));
            return list.apply(this, args);
        };
        await stack.restartWorker();
        await expect.poll(() => said(sessionId), { timeout: 120_000 }).toContain("WENT ON");
        expect((await eventsOf(sessionId)).filter((e) => e.eventType === "session.snapshot_unpublished").map((e) => e.data.reason), "one attempt did not start its model").toEqual(["not_run"]);
        expect(prompts).toHaveLength(2);
    }, { turnTimeoutMs: 15_000 }));

    it("the connection breaks before a command starts, and the worker lives: the model reads that nothing ran", { timeout: TIMEOUT }, () => {
        const answers = [];
        let lost = 0;
        return withStack((position, request) => {
            if (position.step > 0) answers.push(request.messages.at(-1).content);
            return position.step < 2 ? tools(bash("echo one | tee -a runs.txt")) : { content: "DONE" };
        }, async ({ stack, runs, create, said, query, eventsOf }) => {
            const sessionId = await create();
            await stack.call("sendMessage", { sessionId, prompt: "Do it." });
            await expect.poll(() => said(sessionId), { timeout: 60_000 }).toContain("DONE");
            expect(answers[0]).toContain("This call did not start, so nothing of it ran. If it is still needed, run it again.");
            expect(answers[0]).not.toContain("connection reset");
            expect(runs(), "only the second order of the model ran").toEqual(["one"]);
            expect((await query("SELECT status, outcome->>'error' AS error FROM $S.managed_tool_calls WHERE session_id = $1 ORDER BY created_at", [sessionId])))
                .toEqual([{ status: "failed", error: expect.stringContaining("This call did not start") }, { status: "completed", error: null }]);
            expect(endsOf(await eventsOf(sessionId))).toEqual([1, 1]);
        }, { losesRequest: () => {
            if ((lost += 1) === 1) throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "connection reset" });
            return false;
        } });
    });

    // Only a background command is left when the Stop comes.
    for (const when of ["while no worker runs", "while the next worker opens the sandbox", "while the next worker fails to open the sandbox",
        "after the next worker looked at the sandbox and before its model runs"]) {
        it(`a Stop ${when} ends the background command of the cut attempt, and not that of the turn before`, { timeout: TIMEOUT }, () => {
            const never = once();
            return withStack(async (position) => {
                if (position.lastUserText.includes("Next.")) return { content: "HERE" };
                const first = position.lastUserText.includes("Before.");
                if (position.step === 0) return tools(background(first ? "earlier" : "server"));
                if (!first) await never.promise;
                return { content: "ok" };
            }, async ({ stack, prompts, create, said, query, commands }) => {
                const sessionId = await create();
                const rows = async () => (await query(`SELECT status, job_tree_state FROM $S.managed_tool_calls
                    WHERE session_id = $1 ORDER BY created_at`, [sessionId])).map((row) => Object.values(row));
                await stack.call("sendMessage", { sessionId, prompt: "Before." });
                await expect.poll(() => said(sessionId), { timeout: 60_000 }).toContain("ok");
                await stack.call("sendMessage", { sessionId, prompt: "Do it." });
                await expect.poll(rows, { timeout: 60_000 }).toEqual([["completed", "running"], ["completed", "running"]]);
                const stop = async () => {
                    await stack.call("stopSessionTurn", { sessionId, reason: "enough" });
                };
                if (when === "while no worker runs") {
                    await stack.restartWorker({ whileDown: stop });
                } else {
                    const opening = once();
                    const answer = once();
                    const hold = async () => {
                        opening.open();
                        await answer.promise;
                    };
                    const catalog = Object.getPrototypeOf(stack.worker._catalog);
                    const list = catalog.listManagedToolCallsOfTurns;
                    if (when.startsWith("after")) {
                        catalog.listManagedToolCallsOfTurns = async function (...args) {
                            catalog.listManagedToolCallsOfTurns = list;
                            await hold();
                            return list.apply(this, args);
                        };
                    } else commands.beforeAcquire = async () => {
                        commands.beforeAcquire = null;
                        await hold();
                        if (when.includes("fails")) throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "no answer" });
                    };
                    await stack.restartWorker();
                    await opening.promise;
                    await stop();
                    // The worker has the Stop when its row says so, or a moment later.
                    await new Promise((resolve) => setTimeout(resolve, 3_000));
                    answer.open();
                }
                await expect.poll(rows, { timeout: 60_000 }).toEqual([["completed", "running"], ["completed", "exited"]]);
                await stack.call("sendMessage", { sessionId, prompt: "Next." });
                await expect.poll(() => said(sessionId), { timeout: 30_000 }).toContain("HERE");
                expect(prompts.filter((text) => text.includes("Do it.")), "the stopped turn did not start the model again").toHaveLength(1);
                never.open();
            });
        });
    }

    it("a session that wakes up by itself goes on, and its schedule too", { timeout: TIMEOUT }, () => {
        let wakes = 0;
        return withStack((position) => {
            if (position.lastUserText.includes(AGAIN)) return { content: "WENT ON" };
            if (position.lastUserText.includes("Watch it.")) return position.step === 0 ? tools({ name: "cron", args: { seconds: 15, reason: "look at the build" } }) : { content: "watching" };
            if (!position.lastUserText.includes("look at the build")) return { content: "ok" };
            if (position.step > 0) return { content: "looked" };
            wakes += 1;
            return wakes === 1 ? tools(slow("look", 8)) : { content: `WAKE ${wakes}` };
        }, async ({ stack, runs, reached, create, said, eventsOf }) => {
            const sessionId = await create();
            await stack.call("sendMessage", { sessionId, prompt: "Watch it." });
            await reached("look-start");
            await stack.restartWorker();
            await expect.poll(() => said(sessionId), { timeout: 90_000 }).toContain("WENT ON");
            await expect.poll(() => said(sessionId), { timeout: 60_000 }).toContain("WAKE 2");
            expect(runs()).toEqual(["look-start", "look-end"]);
            expect((await eventsOf(sessionId)).filter((e) => e.eventType === "user.message").map((e) => e.data.content).filter((c) => c === "Watch it.")).toHaveLength(1);
        });
    });

    const visitOf = (request) => [...JSON.stringify(request.messages).matchAll(/nodeExecutionId\\*":\\*"(nx-[0-9a-f]+)/g)].at(-1)?.[1];
    it("an agent step of a Workflow gives its real answer", { timeout: TIMEOUT }, () => {
        return withStack((position, request) => {
            if (!(request.tools ?? []).some((tool) => tool.function?.name === "complete_workflow_node")) return { content: "ok" };
            const [call] = callsIn(position.lastUserText);
            const answer = () => tools({ name: "complete_workflow_node", args: {
                outcome: "next", output: { heard: call?.result ?? "NOT INTERRUPTED" }, operation_id: "op-1", node_execution_id: visitOf(request) } });
            if (call) return position.step === 0 ? answer() : { content: "Done." };
            return position.step === 0 ? tools(slow("step", 8)) : position.step === 1 ? answer() : { content: "Done." };
        }, async ({ stack, runs, reached, create, said }) => {
            const { runId } = await startAgentStep(stack, create, said);
            await reached("step-start");
            await stack.restartWorker();
            const run = () => stack.worker._catalog.workflowStore().readRun(runId);
            await expect.poll(async () => (await run())?.status, { timeout: 120_000, interval: 500 }).toMatch(/completed|failed/);
            const ended = await run();
            expect(ended.status, JSON.stringify(ended).slice(0, 2_000)).toBe("completed");
            expect(JSON.stringify(ended)).toContain("step-end");
            expect(runs()).toEqual(["step-start", "step-end"]);
        });
    });

    it("a step that already reported, and whose worker is gone: its turn does not run again, and its background command ends", { timeout: TIMEOUT }, () => {
        const never = once();
        const steps = [];
        return withStack(async (position, request) => {
            if (!(request.tools ?? []).some((tool) => tool.function?.name === "complete_workflow_node")) return { content: "ok" };
            steps.push(position.step);
            if (position.step === 0) return tools(background("server"));
            if (position.step === 1) return tools({ name: "complete_workflow_node", args: {
                outcome: "next", output: { done: true }, operation_id: "op-1", node_execution_id: visitOf(request) } });
            await never.promise;
            return { content: "Done." };
        }, async ({ stack, create, said, query, commands }) => {
            commands.hangs = true;
            const { runId } = await startAgentStep(stack, create, said);
            const jobs = async () => (await query(`SELECT job_tree_state FROM $S.managed_tool_calls WHERE tool_name = 'bash'`)).map((row) => row.job_tree_state);
            const status = async () => (await stack.worker._catalog.workflowStore().readRun(runId))?.status;
            await expect.poll(status, { timeout: 60_000 }).toBe("completed");
            expect(await jobs(), "the end of the command failed on the first worker").toEqual(["running"]);
            await stack.restartWorker({ whileDown: () => { commands.hangs = false; } });
            await expect.poll(jobs, { timeout: 60_000 }).toEqual(["exited"]);
            expect(steps.filter((step) => step === 0), "the turn did not run again").toHaveLength(1);
            never.open();
        });
    });

    it("a step reports while another command of it runs: the command ends, and the portal gets its end, and never two different ones", { timeout: TIMEOUT }, () => withStack((position, request) => {
        if (!(request.tools ?? []).some((tool) => tool.function?.name === "complete_workflow_node")) return { content: "ok" };
        return position.step === 0 ? tools(slow("beside", 60), { name: "complete_workflow_node", args: {
            outcome: "next", output: { done: true }, operation_id: "op-1", node_execution_id: visitOf(request) } }) : { content: "Done." };
    }, async ({ stack, reached, create, said, query, eventsOf, commands }) => {
        // Both calls are in one message. After the report no command starts, so the report waits until this one runs.
        const store = Object.getPrototypeOf(stack.worker._catalog.workflowStore());
        const { completeAgentNode } = store;
        store.completeAgentNode = async function (...args) {
            store.completeAgentNode = completeAgentNode;
            await reached("beside-start");
            return completeAgentNode.apply(this, args);
        };
        const { runId } = await startAgentStep(stack, create, said);
        await expect.poll(async () => (await stack.worker._catalog.workflowStore().readRun(runId))?.status, { timeout: 60_000 }).toBe("completed");
        const rows = () => query("SELECT session_id, status, job_tree_state FROM $S.managed_tool_calls WHERE tool_name = 'bash'");
        await expect.poll(async () => (await rows()).map((row) => row.job_tree_state), { timeout: 30_000 }).toEqual(["exited"]);
        const [{ session_id: child }] = await rows();
        const pairs = async () => {
            const events = await eventsOf(child);
            const starts = events.filter((e) => e.eventType === "tool.execution_start");
            return [starts.map(({ data }) => data.toolName).sort(), endsOf(events).every((ends) => ends > 0)];
        };
        await expect.poll(pairs, { timeout: 30_000 }).toEqual([["bash", "complete_workflow_node"], true]);
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        const events = await eventsOf(child);
        for (const { data: { toolCallId } } of events.filter((e) => e.eventType === "tool.execution_start")) {
            const ends = events.filter((e) => e.eventType === "tool.execution_complete" && e.data.toolCallId === toolCallId);
            expect(new Set(ends.map(({ data }) => data.result?.content ?? data.error)).size, JSON.stringify(ends.map(({ data }) => data))).toBe(1);
        }
        store.completeAgentNode = completeAgentNode;
    }));
});
