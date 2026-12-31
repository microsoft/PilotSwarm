/**
 * Issue 594 with ToolsSandbox: a session with a Dedicated sandbox is told to end while its sub-agent, which has a sandbox of
 * its own, runs a command that does not end. The session ends as asked at the 60 s deadline, and its sandbox goes with it.
 *
 * Real startup paths only (tools-sandbox-scenario-harness.mjs): Worker, portal, sandbox provider with real processes,
 * PostgreSQL. Only the model is scripted.
 *
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-ending-session-pg.test.js
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL, startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 240_000;

async function until(what, ms, read) {
    const deadline = Date.now() + ms;
    for (let last; ;) {
        const value = await read((seen) => { last = seen; });
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`no ${what} after ${ms} ms; last: ${JSON.stringify(last)}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
}

describe("a session with a sandbox that was told to end, with a busy sub-agent", () => {
    for (const end of ["delete", "done"]) {
        it(`${end}: it ends at the deadline, a late message starts no turn, and its sandbox goes with it`, { timeout: TIMEOUT }, async () => {
            const env = getEnv();
            const prompts = [];
            const stack = await startScenarioStack(env, {
                abortInvokeOnSignal: true,
                respond: (_body, position) => {
                    const latest = String(position.lastUserText ?? "");
                    prompts.push(latest);
                    if (latest.includes("PARENT_RUN")) {
                        if (position.step === 0) return { tools: [{ name: "bash", args: { command: "echo parent", description: "start the sandbox" } }] };
                        if (position.step === 1) return { tools: [{ name: "spawn_agent", args: { task: "CHILD_WORK", contract: { purpose: "busy", wakeOn: "completion" } } }] };
                    }
                    if (latest.includes("CHILD_WORK") && position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "touch started; sleep 200", description: "a long command" } }] };
                    }
                    return { content: "ok" };
                },
            });
            const { mgmt } = stack.portal.transport;
            const query = async (sql, args) => (await stack.sqlPool.query(sql.replaceAll("$S", `"${env.cmsSchema}"`), args)).rows;
            const boxOf = async (sessionId) => (await query(
                `SELECT t.sandbox_id, t.compute_state FROM $S.session_sandbox_bindings b JOIN $S.tools_sandboxes t USING (sandbox_id) WHERE b.session_id = $1`, [sessionId]))[0];
            const stateOf = async (sandboxId) => (await query(`SELECT compute_state FROM $S.tools_sandboxes WHERE sandbox_id = $1`, [sandboxId]))[0]?.compute_state;
            try {
                const folder = path.join(stack.sharedRoot, "ending");
                fs.mkdirSync(folder, { recursive: true });
                const { sessionId: parent } = await stack.call("createSession", {
                    model: FIXTURE_QUALIFIED_MODEL, workspace: { root: "shared", folder: "ending" }, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                });
                await stack.call("sendMessage", { sessionId: parent, prompt: "PARENT_RUN" });
                const child = await until("sub-agent", 60_000, async () => (await query(`SELECT session_id FROM $S.sessions WHERE parent_session_id = $1`, [parent]))[0]?.session_id);
                await until("running command of the sub-agent", 60_000, () => fs.existsSync(path.join(folder, "started")));
                await until("end of the parent's turn", 30_000, async (seen) => {
                    const { status } = await mgmt.getSession(parent);
                    seen(status);
                    return status === "idle";
                });
                const [parentBox, childBox] = [await boxOf(parent), await boxOf(child)];
                expect(childBox.sandbox_id).not.toBe(parentBox.sandbox_id);
                expect([parentBox.compute_state, childBox.compute_state]).toEqual(["running", "running"]);

                const startedAt = Date.now();
                const asked = (end === "delete" ? mgmt.deleteSession(parent) : mgmt.completeSession(parent)).then(() => null, (error) => error);
                await until("wait for the sub-agent", 20_000, async () => /waiting|Graceful|shut/i.test((await mgmt.getSession(parent))?.status ?? ""));
                await stack.call("sendMessage", { sessionId: parent, prompt: "LATE_MESSAGE" }).catch(() => {});

                await until(`end of the session (${end})`, 90_000, async (seen) => {
                    const [row] = await query(`SELECT state, deleted_at FROM $S.sessions WHERE session_id = $1`, [parent]);
                    seen(row);
                    return end === "delete" ? row.deleted_at : row.state === "completed";
                });
                expect(Date.now() - startedAt).toBeGreaterThan(55_000);
                await asked;
                expect(prompts.some((prompt) => prompt.includes("LATE_MESSAGE"))).toBe(false);

                const reaches = (box, state) => until(`sandbox in state ${state}`, 60_000, async (seen) => {
                    const now = await stateOf(box.sandbox_id);
                    seen(now);
                    return now === state;
                });
                if (end === "delete") {
                    await Promise.all([reaches(parentBox, "deleted"), reaches(childBox, "deleted")]);
                } else {
                    await reaches(parentBox, "stopped");
                    expect(await stateOf(childBox.sandbox_id), "the sub-agent's command goes on").toBe("running");
                }
            } finally {
                await stack.stop();
            }
        });
    }
});
