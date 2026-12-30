/**
 * The parts of a sandboxed session together: no folder, a person's message while a command runs, a restart of the worker,
 * a Stop and the end of the session. A real worker, portal runtime and Copilot CLI on PostgreSQL 16, with the model
 * scripted. Each command writes a heartbeat file, so a test sees whether it really runs.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const T = { timeout: 300_000 };
const AGAIN = "Work in this session was interrupted.";
const MESSAGE = "Also KIWI";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `respond` gets `hold()`, an answer that does not come before the end of the test, and `beat()`, a command of 3 minutes. */
async function withSession({ respond, noFolder = false, ...options }, body) {
    const asked = [];
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    const hold = async () => { await released; return { content: "too late" }; };
    let dir;
    const beat = (extra = { initial_wait: 100 }) => ({ tools: [{ name: "bash", args: { description: "Work", ...extra,
        command: `echo start >> ${dir}/runs.txt; for i in $(seq 1 900); do date +%s%N > ${dir}/beat; sleep 0.2; done` } }] });
    const stack = await startScenarioStack(getEnv(), { ...options, respond: (request, position) => {
        const text = JSON.stringify(request.messages);
        asked.push({ text, user: position.lastUserText, step: position.step });
        return respond({ position, text, hold, beat });
    } });
    dir = stack.sharedRoot;
    if (noFolder) stack.workspaceProvider.defaultFolders = async () => null;
    const { mgmt } = stack.portal.transport;
    const read = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : "");
    const alive = async () => { const before = read("beat"); await pause(2_000); return before !== read("beat"); };
    const query = async (sql) => (await stack.sqlPool.query(sql.replaceAll("$S", `"${getEnv().cmsSchema}"`), [sessionId])).rows;
    const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } });
    try {
        await stack.call("sendMessage", { sessionId, prompt: "go" });
        await body({
            stack, mgmt, sessionId, asked, read, alive,
            started: () => expect.poll(() => read("runs.txt"), { timeout: 60_000 }).toContain("start"),
            ended: () => expect.poll(alive, { timeout: 20_000, message: "the command ends" }).toBe(false),
            askedFor: (match) => expect.poll(() => asked.some(match), { timeout: 90_000 }).toBe(true),
            write: () => mgmt.steerSessionTurn(sessionId, { text: MESSAGE, requestId: randomUUID() }),
            said: async () => (await mgmt.getSessionEvents(sessionId, 0, 500)).filter((e) => e.eventType === "assistant.message").map((e) => e.data?.content),
            rows: () => query("SELECT status, job_tree_state FROM $S.managed_tool_calls WHERE session_id = $1 AND tool_name = 'bash' ORDER BY created_at"),
            turns: () => query("SELECT turn_index, result_type FROM $S.session_turn_metrics WHERE session_id = $1 ORDER BY turn_index"),
            compute: async () => (await query("SELECT s.compute_state FROM $S.tools_sandboxes s JOIN $S.session_sandbox_bindings b USING (sandbox_id) WHERE b.session_id = $1"))[0]?.compute_state,
        });
    } finally {
        release();
        await stack.stop();
    }
}
const hearsMessage = (request) => request.text.includes("KIWI");
const startsAgain = (request) => request.user.includes(AGAIN);

describe("the parts of a sandboxed session together", () => {
    it.each([["its folders", false], ["no folder", true]])("with %s: a message moves the command to the background, then a Stop of this turn ends it", T, (_name, noFolder) => withSession({
        noFolder, respond: ({ position, text, hold, beat }) => (text.includes("KIWI") ? hold() : position.step === 0 ? beat() : { content: "END" }),
    }, async ({ mgmt, sessionId, started, write, askedFor, alive, rows, ended }) => {
        await started();
        expect(await write()).toMatchObject({ outcome: "accepted" });
        await askedFor(hearsMessage);
        expect(await alive()).toBe(true);
        expect(await rows()).toEqual([{ status: "completed", job_tree_state: "running" }]);
        expect(await mgmt.stopSessionTurn(sessionId)).toMatchObject({ outcome: expect.stringMatching(/^stop/) });
        await ended();
        await expect.poll(async () => (await rows())[0].job_tree_state, { timeout: 20_000 }).toBe("exited");
    }));

    it("a command that a message moved to the background: after a restart the list names it as running, and it runs once", T, () => withSession({
        abortInvokeOnSignal: true, keepRunningOnCancel: true,
        respond: ({ position, text, hold, beat }) => (text.includes(AGAIN) ? { content: "WENT ON" } : text.includes("KIWI") ? hold() : position.step === 0 ? beat() : { content: "END" }),
    }, async ({ stack, started, write, askedFor, said, asked, read, alive }) => {
        await started();
        await write();
        await askedFor(hearsMessage);
        await stack.restartWorker();
        await expect.poll(said, { timeout: 90_000 }).toContain("WENT ON");
        const again = asked.filter((request) => request.text.includes(AGAIN));
        expect(again[0].text).toContain("its command was last seen running in the background at");
        expect(again.at(-1).text, "the person's message is not lost").toContain("KIWI");
        expect(read("runs.txt").trim()).toBe("start");
        expect(await alive()).toBe(true);
    }));

    it("a session without a folder goes on after a restart", T, () => withSession({
        noFolder: true, abortInvokeOnSignal: true, keepRunningOnCancel: true,
        respond: ({ position, hold }) => (position.lastUserText.includes(AGAIN) ? { content: "WENT ON" }
            : position.step === 0 ? { tools: [{ name: "bash", args: { command: "pwd; touch kept", description: "Look" } }] } : hold()),
    }, async ({ stack, asked, askedFor, said }) => {
        await askedFor((request) => request.step === 1);
        await stack.restartWorker();
        await expect.poll(said, { timeout: 90_000 }).toContain("WENT ON");
        const { user } = asked.find(startsAgain);
        expect(user).toContain("- bash, completed, exit code 0\n");
        expect(user).toContain("no-folder");
    }));

    it.each([["its folders", false], ["no folder", true]])("with %s: when the session ends, its background command ends and the sandbox stops", T, (_name, noFolder) => withSession({
        noFolder, respond: ({ position, text, beat }) => (text.includes("KIWI") ? { content: "HEARD" } : position.step === 0 ? beat() : { content: "END" }),
    }, async ({ mgmt, sessionId, started, write, said, alive, compute }) => {
        await started();
        await write();
        await expect.poll(said, { timeout: 30_000 }).toContain("HEARD");
        expect([await alive(), await compute()]).toEqual([true, "running"]);
        await mgmt.completeSession(sessionId, "done");
        await expect.poll(compute, { timeout: 45_000 }).toBe("stopped");
        expect(await alive()).toBe(false);
    }));

    it("a Stop after a restart also ends the command that a message moved to the background in the first attempt", T, () => withSession({
        abortInvokeOnSignal: true,
        respond: ({ position, text, hold, beat }) => (text.includes(AGAIN) || text.includes("KIWI") ? hold() : position.step === 0 ? beat() : { content: "END" }),
    }, async ({ stack, mgmt, sessionId, started, write, askedFor, alive, ended }) => {
        await started();
        await write();
        await askedFor(hearsMessage);
        await stack.restartWorker();
        await askedFor((request) => request.text.includes(AGAIN));
        expect(await alive()).toBe(true);
        await mgmt.stopSessionTurn(sessionId);
        await ended();
    }));

    it.each([["makes no call in the sandbox", false], ["uses the sandbox", true]])("a restart after a background command, and the new attempt %s: a Stop ends the command of the first attempt", T, (_name, uses) => withSession({
        respond: ({ position, hold, beat }) => {
            if (!position.lastUserText.includes(AGAIN)) return position.step === 0 ? beat({ mode: "async" }) : hold();
            return uses && position.step === 0 ? { tools: [{ name: "bash", args: { command: "echo two", description: "Look" } }] } : hold();
        },
    }, async ({ stack, mgmt, sessionId, started, askedFor, alive, ended }) => {
        await started();
        await askedFor((request) => request.step === 1);
        await stack.restartWorker();
        await askedFor((request) => startsAgain(request) && request.step === (uses ? 1 : 0));
        expect(await alive()).toBe(true);
        await mgmt.stopSessionTurn(sessionId);
        await ended();
    }));

    it("a turn that failed after a background command and was tried again at a higher number: a Stop ends the command", T, () => withSession({
        respond: ({ position, hold, beat }) => (position.lastUserText.includes(AGAIN) ? hold()
            : position.step === 0 ? beat({ mode: "async" }) : { httpStatus: 400, message: "scripted failure" }),
    }, async ({ mgmt, sessionId, started, asked, askedFor, alive, ended, turns, rows }) => {
        await started();
        await askedFor(startsAgain);
        expect(asked.find(startsAgain).user, "the list has the call of the attempt that failed").toContain("- bash, completed, ");
        expect(await alive()).toBe(true);
        await mgmt.stopSessionTurn(sessionId);
        await ended();
        await expect.poll(async () => (await turns()).map((turn) => [turn.turn_index, turn.result_type]), { timeout: 10_000 }).toEqual([[0, "error"], [1, "stopped"]]);
        expect(await rows()).toEqual([{ status: "completed", job_tree_state: "exited" }]);
    }));
});
