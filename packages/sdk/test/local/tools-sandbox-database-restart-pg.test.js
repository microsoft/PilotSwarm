/**
 * PostgreSQL goes away while a sandbox works, and comes back. No command runs twice, no second sandbox starts, the next message
 * works, and the clean-up still stops the sandbox.
 *
 * This test stops the database server. It runs only when PS_TEST_PG_DATA names the data folder of the server in DATABASE_URL,
 * and it refuses a folder without the marker file below. Make that file only for a server that nothing else uses. Run the test
 * as the owner of the folder, or as root.
 *
 *   touch /path/to/data/pilotswarm-tests-may-stop-this-server
 *   PS_TEST_PG_DATA=/path/to/data npx vitest run test/local/tools-sandbox-database-restart-pg.test.js
 */
import "../helpers/tools-sandbox-on.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL, startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const DATA = process.env.PS_TEST_PG_DATA;
const MARKER = "pilotswarm-tests-may-stop-this-server";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs pg_ctl of the same version as the server, as the owner of the data folder. */
function pgCtl(...args) {
    const server = fs.readFileSync(path.join(DATA, "postmaster.opts"), "utf8").split(" ")[0];
    const { uid, gid } = fs.statSync(DATA);
    execFileSync(path.join(path.dirname(server), "pg_ctl"), ["-D", DATA, "-w", ...args], {
        cwd: "/", stdio: "ignore", ...(process.getuid() === 0 ? { uid, gid } : {}),
    });
}

/** Reads until there is a value. The database may be away, so an error only means "not yet". */
async function until(what, ms, read) {
    const deadline = Date.now() + ms;
    for (let last; ;) {
        const value = await Promise.resolve().then(read).catch((error) => { last = error; });
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`no ${what} after ${ms} ms; last error: ${last?.message}`);
        await sleep(200);
    }
}

const skipped = DATA ? "" : " (skipped: PS_TEST_PG_DATA names no data folder of a server that may stop)";

describe.skipIf(!DATA)(`PostgreSQL restarts while a sandbox works${skipped}`, () => {
    beforeAll(() => {
        if (!fs.existsSync(path.join(DATA, MARKER))) throw new Error(`This test stops the PostgreSQL server of ${DATA}. If nothing else uses it, make the file ${MARKER} there.`);
    });
    const getEnv = useSuiteEnv(import.meta.url);
    for (const [during, mode, awayMs] of [
        ["command", "fast", 5_000],
        ["command", "immediate", 20_000],
        ["command", "immediate", 90_000],
        ["start", "immediate", 20_000],
        ["stop", "immediate", 20_000],
    ]) {
        it(`during the ${during}, ${mode}, away for ${awayMs / 1000} s`, { timeout: 300_000 }, async () => {
            const env = getEnv();
            const reached = {};
            /** The first start, or the first stop, takes longer than the database is away. */
            const slow = async (what) => {
                if (during !== what || reached[what]) return;
                reached[what] = true;
                await sleep(10_000);
            };
            const stack = await startScenarioStack(env, {
                beforeAcquire: (request) => request.intent === "reconcile" ? undefined : slow("start"),
                wrapProvider: (provider) => {
                    const { stop } = provider;
                    provider.stop = async (request) => { await slow("stop"); return stop.call(provider, request); };
                    return provider;
                },
                respond: (_body, position) => {
                    const prompt = String(position.lastUserText ?? "");
                    if (prompt.includes("HELLO")) return { content: "HELLO-BACK" };
                    // After a lost turn, the model gets the results of its finished calls as a list in the prompt.
                    if (prompt.includes("moves-end") && prompt.includes("RECOVERED_MANAGED_TOOL_OUTCOMES")) return { content: "READ moves-end" };
                    if (position.toolResults.length) return { content: `READ ${position.toolResults.join("|")}` };
                    return { tools: [{ name: "bash", args: { command: `echo moves >> runs.txt; sleep ${during === "command" ? 25 : 1}; echo moves-$(echo end)`, description: "moves" } }] };
                },
            });
            stack.sqlPool.on("error", () => {});
            const query = async (sql, args) => (await stack.sqlPool.query(sql.replaceAll("$S", `"${env.cmsSchema}"`), args)).rows;
            const answers = async (sessionId) => (await query(
                `SELECT data->>'content' AS content FROM $S.session_events WHERE session_id = $1 AND event_type = 'assistant.message' ORDER BY seq`, [sessionId])).map((row) => String(row.content));
            try {
                const [{ data_directory: served }] = await query("SHOW data_directory");
                expect(fs.realpathSync(served), "PS_TEST_PG_DATA is the server of DATABASE_URL").toBe(fs.realpathSync(DATA));
                const folder = path.join(stack.sharedRoot, "moves");
                fs.mkdirSync(folder, { recursive: true });
                const runs = () => fs.existsSync(path.join(folder, "runs.txt")) && fs.readFileSync(path.join(folder, "runs.txt"), "utf8");
                const restartDatabase = async () => {
                    pgCtl("stop", "-m", mode);
                    try { await sleep(awayMs); } finally { pgCtl("start", "-l", path.join(DATA, "restart-test.log")); }
                };

                const { sessionId } = await stack.call("createSession", {
                    model: FIXTURE_QUALIFIED_MODEL, workspace: { root: "shared", folder: "moves" }, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                });
                await stack.call("sendMessage", { sessionId, prompt: "MOVES" });
                if (during === "command") await until("running command", 60_000, runs);
                if (during === "start") await until("start of the sandbox", 60_000, () => reached.start);
                if (during !== "stop") await restartDatabase();

                if (during === "start") {
                    // The sandbox is there while the database is still away, so the call fails before the command starts, and the
                    // turn ends. Chat events of that time are lost, as for a turn on the Worker: the chat may not show the answer.
                    // The session keeps it.
                    await until("end of the turn", 90_000, async () => /READ .*ECONNREFUSED/.test((await stack.call("getSession", { sessionId })).result ?? ""));
                } else {
                    const answer = await until("answer", 90_000, async () => (await answers(sessionId)).find((content) => content.startsWith("READ")));
                    expect(answer).toContain("moves-end");
                }
                await stack.call("sendMessage", { sessionId, prompt: "HELLO" });
                await until("answer to the next message", 60_000, async () => (await answers(sessionId)).includes("HELLO-BACK"));

                const box = async () => (await query(
                    `SELECT t.sandbox_id, t.compute_state, t.version FROM $S.session_sandbox_bindings b JOIN $S.tools_sandboxes t USING (sandbox_id) WHERE b.session_id = $1`, [sessionId]))[0];
                await until("end of the turn", 60_000, async () => (await stack.portal.transport.mgmt.getSession(sessionId))?.status === "idle");
                const { sandbox_id: sandboxId, version } = await box();
                await stack.call("stopToolsSandboxCompute", { sandboxId, version: Number(version) });
                if (during === "stop") {
                    await until("stop of the sandbox", 60_000, () => reached.stop);
                    await restartDatabase();
                }
                await until("stopped sandbox", 60_000, async () => (await box()).compute_state === "stopped");

                expect(runs(), "how often the command ran").toBe(during === "start" ? false : "moves\n");
                expect(new Set(stack.provider.observedAcquires.map((request) => request.allocationId)).size, "sandboxes that started").toBe(1);
                expect(await query(`SELECT scope, status FROM $S.tools_sandbox_cleanup WHERE status <> 'completed'`)).toEqual([]);
            } finally {
                await stack.stop();
            }
        });
    }
});
