/**
 * Restart sandbox, end to end: real worker, portal runtime, Web API and Copilot CLI on PostgreSQL 16, with the model scripted. The
 * provider runs the commands as real processes.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { ToolsSandboxProviderError } from "../../dist/index.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 180_000 };
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const bash = (command, extra = {}) => ({ name: "bash", args: { command, description: command, ...extra } });
const SERVE = [bash("echo kept > kept.txt; echo $$ > server.pid; exec sleep 600", { mode: "async", shellId: "server", description: "Start the dev server" })];

/** Each prompt "RUN <name>" makes the calls of `plans[name]`, one after the other. */
async function withStack(plans, body) {
    /** The requests to the provider that start something. */
    const starts = [];
    const pod = { refuses: null };
    const stack = await startScenarioStack(getEnv(), {
        beforeAcquire: async (request) => {
            if (request.intent === "reconcile") return;
            if (pod.refuses) throw pod.refuses;
            const { allocationId, ...binding } = request.binding;
            if (!starts.some((start) => start.allocationId === allocationId)) starts.push({ allocationId, role: request.member.role, binding, workspace: request.workspace });
        },
        respond: (_request, position) => {
            const step = plans[/RUN (\w+)/.exec(String(position.lastUserText ?? ""))?.[1]]?.[position.step];
            return step ? { tools: [step] } : { content: `SAID:${position.toolResults.join("|")}` };
        },
    });
    const seen = {};
    const run = async (sessionId, name) => {
        await stack.call("sendMessage", { sessionId, prompt: `RUN ${name}` });
        const turn = await stack.waitForTurn(sessionId, seen[sessionId] ?? 0, 60_000);
        expect(turn.failed || turn.timedOut, turn.error).toBeFalsy();
        seen[sessionId] = turn.maxSeq;
        return turn.content;
    };
    const create = async (toolsSandbox = DEDICATED) => (await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox })).sessionId;
    const restart = async (sessionId, { as = "ana", ...input } = {}) => {
        const answer = await fetch(`${stack.apiBaseUrl}/sessions/${sessionId}/tools-sandbox/restart`,
            { method: "POST", headers: { "content-type": "application/json", "x-test-principal": as }, body: JSON.stringify(input) });
        return { status: answer.status, ...await answer.json() };
    };
    const state = async (sessionId) => (await stack.call("getSession", { sessionId })).toolsSandbox.computeState;
    try {
        await body({ stack, run, create, restart, state, starts, pod });
    } finally {
        await stack.stop();
    }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

it("a restart ends the commands, starts exactly one new pod with the same folders, and keeps the files", TIMEOUT, async () => {
    await withStack({ serve: SERVE, look: [bash("cat kept.txt")] }, async ({ stack, run, create, restart, state, starts }) => {
        const sessionId = await create();
        await run(sessionId, "serve");
        const find = (dir) => fs.readdirSync(dir, { recursive: true }).find((file) => path.basename(file) === "server.pid");
        const pid = Number(fs.readFileSync(path.join(stack.homeRoot, find(stack.homeRoot)), "utf8"));
        expect([alive(pid), starts.length, await state(sessionId)]).toEqual([true, 1, "running"]);

        const answer = await restart(sessionId);
        expect(answer).toMatchObject({ status: 200, result: { state: "running", endedCalls: [{ sessionId, toolName: "bash", description: "Start the dev server" }] } });
        expect([alive(pid), await state(sessionId)]).toEqual([false, "running"]);

        // The pod of the person is the pod that the agent would have started.
        const [first, second] = starts;
        expect([first.role, second.role]).toEqual(["agent", "control"]);
        expect({ binding: second.binding, workspace: second.workspace }).toEqual({ binding: first.binding, workspace: first.workspace });
        expect(first.workspace.folders.length).toBeGreaterThan(1);

        // The agent works on in it: no other pod starts.
        expect(await run(sessionId, "look")).toContain("kept");
        expect(starts).toHaveLength(2);
        expect(stack.provider.observedStops).toHaveLength(1);
    });
});

it("Shared: the commands of all sessions end, and both work on in the one new pod", TIMEOUT, async () => {
    await withStack({ one: [bash("sleep 600", { mode: "async", description: "Watch" })], two: [bash("sleep 600", { mode: "async", description: "Serve" })], look: [bash("echo here")] },
        async ({ stack, run, create, restart, starts }) => {
            const { sandboxId } = await stack.call("createToolsSandbox", { name: "build-box", profileId: "proc-runtime24", idempotencyKey: randomUUID() });
            const [a, b] = [await create({ kind: "shared", sandboxId }), await create({ kind: "shared", sandboxId })];
            await run(a, "one");
            await run(b, "two");
            const { result } = await restart(b);
            expect(result.endedCalls.map(({ sessionId, description }) => [sessionId, description]).sort()).toEqual([[a, "Watch"], [b, "Serve"]].sort());
            expect([await run(a, "look"), await run(b, "look"), starts.length]).toEqual([expect.stringContaining("here"), expect.stringContaining("here"), 2]);
            expect(starts[1].workspace).toEqual(starts[0].workspace);
        });
});

it("a start that fails gives the reason, and the agent's next command starts the sandbox", TIMEOUT, async () => {
    await withStack({ look: [bash("echo here")] }, async ({ run, create, restart, state, starts, pod }) => {
        const sessionId = await create();
        await run(sessionId, "look");
        pod.refuses = new ToolsSandboxProviderError({ code: "PROFILE_UNAVAILABLE", retryable: false, message: "No node for this profile is free." });
        expect(await restart(sessionId)).toMatchObject({ ok: false, error: { code: "PROFILE_UNAVAILABLE", message: "No node for this profile is free." } });
        await expect.poll(() => state(sessionId), { timeout: 10_000 }).toBe("stopped");
        pod.refuses = null;
        expect(await run(sessionId, "look")).toContain("here");
        expect(starts).toHaveLength(2);
    });
});

it("refused, and nothing stops: another person, and an agent", TIMEOUT, async () => {
    await withStack({ look: [bash("echo here")] }, async ({ run, create, restart, state, starts }) => {
        const sessionId = await create();
        await run(sessionId, "look");
        expect((await restart(sessionId, { as: "bob" })).status).toBe(404);
        expect((await restart(sessionId, { originatingSessionId: sessionId })).status).toBe(403);
        expect([await state(sessionId), starts.length]).toEqual(["running", 1]);
    });
});
