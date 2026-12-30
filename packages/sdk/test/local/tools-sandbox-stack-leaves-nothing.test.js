/**
 * The stacks of the sandbox tests leave nothing behind: no sandbox process, no cleanup driver and no growing number of
 * database connections, after a normal end and after a start that failed. Otherwise a file with many tests fills the
 * memory of a small HorizonDB, and the tests that run at that moment turn red.
 *
 * It counts the connections that carry the name of this process: the pools of Duroxide, of the session catalog and of the
 * facts. It does not see the Worker's listener for turn control, which has a fixed name of its own.
 */
import "../helpers/tools-sandbox-on.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 300_000 };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Every pool of this process, also the native one of Duroxide, tells the server this name.
const name = `leaves-nothing-${randomUUID().slice(0, 8)}`;
// A pool opens its connections when it needs them. With one connection each, the count of the pools is exact.
const settings = { PGAPPNAME: name, DUROXIDE_PG_POOL_MAX: "1" };
const before = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
let sql;

beforeAll(async () => {
    Object.assign(process.env, settings);
    sql = new pg.Client({ connectionString: getEnv().store, application_name: `${name}-look` });
    await sql.connect();
});
afterAll(async () => {
    await sql?.end();
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

/** Duroxide closes the pool of a stopped Worker only when the garbage collector takes it, so the test asks for that. */
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc");

const connections = async () => (await sql.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [name])).rows[0].n;

/**
 * duroxide-node 0.2.4 never lets go of a client that had a call end with an error, such as a wait that ran out. Each
 * portal has one, so each ended stack may keep this one pool. Set it to 0 when Duroxide is corrected.
 */
const KEPT_BY_DUROXIDE = 1;

/** Duroxide also keeps the functions of the last Worker of a process, and with them its pool. */
const LAST_WORKER = 1;

/** Waits until the connections that are open are at most `limit`, once everything without an owner is collected. */
const expectConnections = (limit) => expect.poll(async () => { collect(); return connections(); }, { timeout: 20_000, interval: 250 }).toBeLessThanOrEqual(limit);
let endedStacks = 0;
const limitNow = () => LAST_WORKER + endedStacks * KEPT_BY_DUROXIDE;

/** Processes of this test that still run, with `text` in their command. */
const processes = (text) => execFileSync("ps", ["-A", "-o", "args="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(text));
/** The stand-in sandboxes of this process. */
const sandboxes = () => execFileSync("ps", ["-A", "-o", "ppid=,args="], { encoding: "utf8" })
    .split("\n").filter((line) => Number.parseInt(line, 10) === process.pid && line.includes("supervised-process-tools-sandbox-holder"));

/** A stack whose agent runs this one command, after a person's message. */
async function stackWithCommand(command) {
    const respond = (_request, position) => position.step === 0
        ? { tools: [{ name: "bash", args: { command, description: "work", initial_wait: 100 } }] } : { content: "done" };
    const stack = await startScenarioStack(getEnv(), { respond });
    try {
        const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } });
        await stack.call("sendMessage", { sessionId, prompt: "go" });
        return { stack, sessionId };
    } catch (error) {
        await stack.stop();
        throw error;
    }
}

it("stacks that ended leave no sandbox, and their connections do not add up beyond the fault of Duroxide", TIMEOUT, async () => {
    for (let round = 1; round <= 4; round += 1) {
        const { stack, sessionId } = await stackWithCommand("echo hello");
        try {
            expect((await stack.waitForTurn(sessionId)).content).toBe("done");
            expect(sandboxes().length).toBeGreaterThan(0);
            expect(await connections()).toBeGreaterThan(0);
        } finally {
            await stack.stop();
        }
        expect.soft(sandboxes()).toEqual([]);
        await getEnv().reset();
        endedStacks += 1;
        await expectConnections(limitNow());
    }
});

it("a command that still runs when its stack ends, ends too", TIMEOUT, async () => {
    const command = `sleep 3${String(Date.now()).slice(-6)}`;
    const { stack } = await stackWithCommand(command);
    try {
        await expect.poll(() => processes(command).length, { timeout: 60_000 }).toBeGreaterThan(0);
    } finally {
        await stack.stop();
    }
    await expect.poll(() => processes(command), { timeout: 5_000 }).toEqual([]);
    endedStacks += 1;
});

it("a stack whose portal failed after it opened its storage leaves no driver and no more connections", TIMEOUT, async () => {
    const failedStart = async () => {
        let opened = 0;
        const start = vi.spyOn(PortalRuntime.prototype, "start").mockImplementationOnce(async function () {
            const before = await connections();
            await this.transport.start();
            opened = await connections() - before;
            throw new Error("out of memory");
        });
        await expect(startScenarioStack(getEnv(), { respond: () => ({ content: "ok" }) })).rejects.toThrow("out of memory");
        start.mockRestore();
        expect(opened).toBeGreaterThan(0);
        await getEnv().reset();
        endedStacks += 1;
        await expectConnections(limitNow());
    };
    const warn = vi.spyOn(console, "warn");
    try {
        await failedStart();
        // A driver that still runs asks each 100 ms for tables that are gone now.
        warn.mockClear();
        await pause(1_000);
        expect(warn.mock.calls.flat().filter((text) => String(text).includes("ToolsSandboxCleanupDriver"))).toEqual([]);
        await failedStart();
    } finally {
        warn.mockRestore();
    }
});
