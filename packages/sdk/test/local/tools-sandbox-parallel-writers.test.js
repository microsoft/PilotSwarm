/**
 * Several sessions in one clone. By default nothing is locked: their commands and saves run at the same time, as on a Worker.
 * With `oneWriterPerClone` of the repo provider, only one of them writes at a time.
 *
 * Real startup paths: worker, portal, repo service, PostgreSQL 16, a sandbox of real processes, and a scripted model.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL, startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 120_000 };
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };

/** "MEET a b": says that `a` runs, and waits until `b` runs too. "JOB": leaves a command behind. "SAY x": one command. */
function respond(_request, position) {
    if (position.step > 0) return { content: position.toolResults.join("|") };
    const [what, mine, other] = position.lastUserText.split(/\s+/);
    const command = what === "MEET" ? `touch ${mine}.run; for i in $(seq 1 80); do [ -e ${other}.run ] && echo BOTH_RUN && exit 0; sleep 0.1; done; echo ALONE`
        : what === "JOB" ? "while true; do date +%s%N > job.txt; sleep 0.2; done" : `echo ${mine}_RAN`;
    return { tools: [{ name: "bash", args: { command, description: "work", ...(what === "JOB" ? { mode: "async", shellId: "job", initial_wait: 1 } : {}) } }] };
}

async function withStack(oneWriterPerClone, body) {
    const stack = await startScenarioStack(getEnv(), { respond, oneWriterPerClone });
    const { mgmt, client } = stack.portal.transport;
    const owner = stack.auth.principal;
    const x = {
        stack, mgmt,
        turn: async (sessionId, prompt) => {
            const after = Math.max(0, ...(await mgmt.getSessionEvents(sessionId, 0, 500)).map((event) => Number(event.seq)));
            await stack.call("sendMessage", { sessionId, prompt });
            return (await stack.waitForTurn(sessionId, after, 60_000)).content;
        },
        /** A session and its sub-agent in one clone, each with a sandbox of its own. */
        tree: async () => {
            const [sessionId, childId] = [randomUUID(), randomUUID()];
            const clone = await stack.createRepoClone(sessionId);
            const more = { model: FIXTURE_QUALIFIED_MODEL, owner, workspace: { schema: 1, ...clone.workspace } };
            await client.createSession({ ...more, sessionId, toolsSandbox: DEDICATED });
            await client.createSession({ ...more, sessionId: childId, parentSessionId: sessionId });
            return { sessionId, childId, dir: path.join(stack.gitRoot, clone.workspace.folder) };
        },
        shared: async () => {
            const box = await stack.call("createToolsSandbox", { name: "box", profileId: "proc-runtime24", idempotencyKey: randomUUID(), workspace: { root: "git", folder: "app" } });
            const join = async () => (await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } })).sessionId;
            return { sessionId: await join(), childId: await join(), dir: path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app") };
        },
        save: (sessionId, text) => stack.call("sessionWorkspaceFiles", {
            sessionId, call: { op: "write", folder: "working", path: "saved.txt", contentBase64: Buffer.from(text).toString("base64"), operationId: randomUUID() },
        }),
        pods: (sessionId) => new Set(stack.provider.observedAcquires.filter((one) => one.sessionId === sessionId).map((one) => one.allocationId)).size,
    };
    try { await body(x); } finally { await stack.stop(); }
}
/** Whether the command that JOB left behind still writes. */
async function jobWrites(dir) {
    const read = () => fs.readFileSync(path.join(dir, "job.txt"), "utf8");
    const before = read();
    return await expect.poll(read, { timeout: 5_000 }).not.toBe(before).then(() => true, () => false);
}

describe("Several sessions in one clone", () => {
    for (const place of ["tree", "shared"]) {
        it(`by default their commands run at the same time, and a person can save meanwhile (${place})`, TIMEOUT, () => withStack(undefined, async (x) => {
            const { sessionId, childId, dir } = await x[place]();
            const both = await Promise.all([x.turn(sessionId, "MEET one two"), x.turn(childId, "MEET two one")]);
            for (const said of both) expect(said).toContain("BOTH_RUN");

            await x.turn(sessionId, "JOB");
            await x.save(sessionId, "from the Files tab");
            expect(fs.readFileSync(path.join(dir, "saved.txt"), "utf8")).toBe("from the Files tab");
            expect(await x.turn(childId, "SAY other")).toContain("other_RAN");
            expect(await jobWrites(dir), "the command goes on").toBe(true);
            expect(await x.mgmt._catalog.listCheckoutWriterLeases()).toEqual([]);
        }));

        it(`with oneWriterPerClone, the second one is told that the clone is busy (${place})`, TIMEOUT, () => withStack(true, async (x) => {
            const { sessionId, childId, dir } = await x[place]();
            await x.turn(sessionId, "JOB");
            expect(await x.turn(childId, "SAY other")).toContain("WORKSPACE_BUSY");
            await expect(x.save(sessionId, "too early")).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
            expect(fs.existsSync(path.join(dir, "saved.txt"))).toBe(false);
        }));
    }
});

describe("A sandbox from before the lock was taken away", () => {
    const withChange = (body) => {
        let locked = true;
        return withStack(() => locked, (x) => body(x, () => { locked = false; }));
    };

    it("Dedicated: it starts again once, but not while a command runs in it; a save works at once", TIMEOUT, () => withChange(async (x, change) => {
        const { sessionId, childId, dir } = await x.tree();
        await x.turn(sessionId, "SAY one");
        await x.turn(childId, "JOB");
        change();
        for (let i = 0; i < 2; i += 1) expect(await x.turn(sessionId, "SAY two")).toContain("two_RAN");
        expect(x.pods(sessionId)).toBe(2);

        expect(await x.turn(childId, "SAY three")).toContain("a command still runs in it");
        await x.save(childId, "saved beside the command");
        expect(await jobWrites(dir), "nothing ended the command").toBe(true);
        await x.stack.call("restartToolsSandbox", { sessionId: childId });
        expect(await x.turn(childId, "SAY three")).toContain("three_RAN");
        expect(await x.mgmt._catalog.listCheckoutWriterLeases(), "the old lock went with the old pod").toEqual([]);
    }));

    it("Shared: a save works at once, and commands work after the next start", TIMEOUT, () => withChange(async (x, change) => {
        const { sessionId, childId } = await x.shared();
        await x.turn(sessionId, "JOB");
        change();
        expect(await x.turn(childId, "SAY two")).toContain("The sandbox gets the new ones at its next start");
        await x.save(childId, "saved beside the command");
        await x.stack.call("restartToolsSandbox", { sessionId });
        expect(await x.turn(childId, "SAY two")).toContain("two_RAN");
        expect(await x.turn(sessionId, "SAY one")).toContain("one_RAN");
        expect(await x.mgmt._catalog.listCheckoutWriterLeases()).toEqual([]);
    }));
});
