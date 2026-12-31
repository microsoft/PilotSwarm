/**
 * Somebody deletes the working folder of a running sandbox by hand and makes a new one at the same path. The folder provider
 * sees no difference. For the place pass (test/helpers/place): the sandbox still has the old folder, so the next call is
 * refused before anything runs, with a sentence that names the folder. After a stop, the next command works in the new folder.
 * The other case, a folder that the provider saw missing, is R2 in workspace-turn.test.js: there the sandbox restarts by itself.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCatalog } from "../helpers/cms-helpers.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createManagementClient } from "../helpers/local-workers.js";
import { scriptTurns } from "../helpers/scripted-model.mjs";
import { withScriptedModel } from "../helpers/scripted-workers.js";

const TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);
const owner = { provider: "test", subject: "place-pass", email: null, displayName: "Place pass" };
const turn = (command) => [
    { tools: [{ name: "bash", args: { command, description: "test command" } }] },
    (_body, position) => ({ content: position.toolResults.join("") }),
];

/** Another provider can show a deleted folder only in a real pod. */
const { PS_TEST_PLACE, PS_TEST_SANDBOX_MODULE } = process.env;
describe.runIf(PS_TEST_PLACE && (!PS_TEST_SANDBOX_MODULE || PS_TEST_PLACE !== "proc-runtime24"))("a folder that somebody deleted by hand", () => {
    it("the next command is refused with the name of the folder and runs nothing; after a stop it works in the new folder", { timeout: TIMEOUT }, async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-by-hand-")));
        const folder = path.join(root, "my-project");
        fs.mkdirSync(folder);
        const catalog = await createCatalog(getEnv());
        const management = await createManagementClient(getEnv());
        const respond = scriptTurns([turn("echo one > one.txt; pwd"), turn("echo two > two.txt; pwd"), turn(`echo two > ${root}/two.txt; echo ran`), turn("echo three > three.txt; pwd")]);
        try {
            await withScriptedModel(getEnv(), { respond, worker: { workspaceRoots: [{ name: "a", path: root }] } }, async ({ client, qualifiedModel }) => {
                const sessionId = randomUUID();
                const session = await client.createSession({ sessionId, model: qualifiedModel, owner, workspace: { root: "a", folder: "my-project" } });
                expect(await session.sendAndWait("one", TIMEOUT)).toContain(folder);
                expect(fs.existsSync(path.join(folder, "one.txt"))).toBe(true);

                fs.rmSync(folder, { recursive: true });
                fs.mkdirSync(folder);
                // A network file system can still show the old folder for a second.
                await new Promise((done) => setTimeout(done, 2_500));
                // Also a command that does not need the folder.
                for (const message of ["two", "two again"]) {
                    const answer = await session.sendAndWait(message, TIMEOUT);
                    expect(answer).toMatch(/my-project|"work"/);
                    expect(answer).not.toMatch(/stale file handle|permission denied|CALL_OUTCOME_UNKNOWN/i);
                }
                expect([...fs.readdirSync(folder), ...fs.readdirSync(root)]).toEqual(["my-project"]);

                const { sandboxId } = (await catalog.getSession(sessionId)).toolsSandbox;
                const { version } = await catalog.getToolsSandbox(sandboxId);
                await management.stopToolsSandboxCompute({ provider: owner.provider, subject: owner.subject }, { sandboxId, version });
                expect(await session.sendAndWait("three", TIMEOUT)).toContain(folder);
                expect(fs.readdirSync(folder)).toEqual(["three.txt"]);
            });
        } finally {
            await management.stop();
            await catalog.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
