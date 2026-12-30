/**
 * A person's message into a running turn whose sandbox commands still run, end to end on PostgreSQL 16: real worker, portal
 * runtime and Copilot CLI, with the model scripted. On the Worker, the Copilot CLI moves the command to the background.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { ManagedSession } from "../../src/managed-session.ts";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const bash = (command) => ({ name: "bash", args: { command, description: "Work", initial_wait: 100 } });

/** A turn runs `commands` at the same time. When all of them run, the person's message comes. */
async function messageDuring(commands, options, check) {
    const requests = [];
    const stack = await startScenarioStack(getEnv(), {
        ...options,
        respond: (request, position) => {
            const text = JSON.stringify(request.messages);
            requests.push({ text, at: Date.now() });
            return position.step === 0 && !text.includes("KIWI") ? { tools: commands.map(bash) } : { content: `SAID:${position.toolResults.join("|")}` };
        },
    });
    const { mgmt } = stack.portal.transport;
    try {
        const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED });
        const files = (name) => path.join(stack.aliceSandboxDir, name);
        await stack.call("sendMessage", { sessionId, prompt: "go" });
        await expect.poll(() => commands.every((_command, index) => fs.existsSync(files(`started-${index}`))), { timeout: 60_000 }).toBe(true);
        const sentAt = Date.now();
        expect(await mgmt.steerSessionTurn(sessionId, { text: "Also KIWI", requestId: randomUUID() })).toMatchObject({ outcome: "accepted" });
        const turn = await stack.waitForTurn(sessionId, 0, 60_000);
        expect(turn.failed || turn.timedOut, turn.error).toBeFalsy();
        const heardAfter = requests.find(({ text }) => text.includes("KIWI")).at - sentAt;
        const { rows } = await stack.sqlPool.query(
            `SELECT status, job_tree_state FROM "${getEnv().cmsSchema}".managed_tool_calls WHERE session_id = $1 AND tool_name = 'bash'`, [sessionId]);
        await check({ stack, sessionId, files, heardAfter, rows, turn });
    } finally {
        await stack.stop();
    }
}
const working = (index, seconds) => `touch started-${index}; sleep ${seconds}; echo done > ended-${index}`;

describe("a message into a turn that waits for sandbox commands", () => {
    it("reaches the agent at once, and both commands go on in the background", { timeout: TIMEOUT }, async () => {
        await messageDuring([working(0, 25), working(1, 25)], {}, async ({ stack, sessionId, files, heardAfter, rows }) => {
            expect(heardAfter).toBeLessThan(10_000);
            expect(rows).toEqual([1, 2].map(() => ({ status: "completed", job_tree_state: "running" })));
            const { rows: calls } = await stack.sqlPool.query(
                `SELECT call_id FROM "${getEnv().cmsSchema}".managed_tool_calls WHERE session_id = $1 AND tool_name = 'bash'`, [sessionId]);
            expect(stack.provider.observedMoves.map((names) => [...names].sort())).toEqual([calls.map(({ call_id }) => call_id).sort()]);
            expect(fs.existsSync(files("ended-0"))).toBe(false);
            await expect.poll(() => fs.existsSync(files("ended-0")) && fs.existsSync(files("ended-1")), { timeout: 40_000 }).toBe(true);
        });
    });

    it.each([
        ["does not have the call", false, 0],
        ["refuses", async () => { throw new Error("no"); }, 1],
        ["never answers", () => new Promise(() => {}), 1],
    ])("comes after the command, as before, if the sandbox provider %s", { timeout: TIMEOUT }, async (_name, moveToBackground, asked) => {
        await messageDuring([working(0, 6)], { moveToBackground }, async ({ stack, files, rows }) => {
            expect(stack.provider.observedMoves).toHaveLength(asked);
            expect(fs.existsSync(files("ended-0"))).toBe(true);
            expect(rows).toEqual([{ status: "completed", job_tree_state: "exited" }]);
        });
    });

    it.each([
        ["asks for its own turn", false],
        ["does not touch the next turn if its own turn was stopped meanwhile", true],
    ])("a message whose send returns late %s", { timeout: 30_000 }, async (_name, stopFirst) => {
        const asked = [];
        const listeners = new Set();
        let release;
        const copilotSession = {
            on: (type, handler) => {
                const entry = typeof type === "function" ? [null, type] : [type, handler];
                listeners.add(entry);
                return () => listeners.delete(entry);
            },
            registerTools() {},
            abort() {},
            send: async ({ mode }) => {
                if (mode === "immediate") await new Promise((done) => { release = done; });
                return randomUUID();
            },
        };
        const stop = async ({ turn }) => {
            managed.requestStop("enough");
            [...listeners].forEach(([type, handler]) => {
                if (type === null || type === "session.idle") handler({ type: "session.idle", data: {} });
            });
            expect(await turn).toMatchObject({ type: "stopped" });
        };
        const managed = new ManagedSession("one-warm-session", copilotSession, {
            toolsSandboxManaged: {
                catalog: {},
                reconcileBeforeTurn: async () => ({ blocked: false, resolved: [], runningCalls: [] }),
                moveWaitingCallsToBackground: async (signal) => { asked.push(signal); },
            },
        });
        const start = async (turnIndex) => {
            let port;
            const turn = managed.runTurn(`turn ${turnIndex}`, { turnIndex, turnControl: { attach: (own) => { port = own; }, heldStop: () => null, gateOpened() {}, detach() {} } });
            await expect.poll(() => port?.gate(), { timeout: 10_000 }).toBe("open");
            return { turn, port };
        };

        const first = await start(7);
        const sent = first.port.sendSteer("Also KIWI", () => {});
        await expect.poll(() => release, { timeout: 10_000 }).toBeTruthy();
        let running = first;
        if (stopFirst) {
            await stop(first);
            running = await start(8);
        }
        release();
        await sent;
        expect(asked).toHaveLength(stopFirst ? 0 : 1);
        await stop(running);
    });
});
