/**
 * A session whose home lies on another disk than its working folder, as in a deployment. For the place pass
 * (test/helpers/place), and only with PLACE_HOME_ROOT=<a folder on the disk of the homes>. The other tests have both folders
 * below the temporary folder.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createBuiltInWorkspaceProvider } from "../../src/index.ts";
import { useSuiteEnv } from "../helpers/local-env.js";
import { scriptTurns } from "../helpers/scripted-model.mjs";
import { withScriptedModel } from "../helpers/scripted-workers.js";

const TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);
const { PS_TEST_PLACE, PLACE_HOME_ROOT } = process.env;

describe.runIf(PS_TEST_PLACE && PLACE_HOME_ROOT)("a home on its own disk", () => {
    it("the agent works in its folder, reads a file of the home and writes one there", { timeout: TIMEOUT }, async () => {
        const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-home-root-")));
        const homes = fs.realpathSync(PLACE_HOME_ROOT);
        const run = `ps-home-${randomUUID()}`;
        const home = path.join(homes, run, "users", "_anon");
        const work = path.join(base, "work");
        fs.mkdirSync(home, { recursive: true });
        fs.mkdirSync(work);
        fs.writeFileSync(path.join(home, "notes.txt"), "from the home\n");
        const folders = Object.assign(createBuiltInWorkspaceProvider([{ name: "git", path: base }, { name: "home", path: homes }]), {
            defaultFolders: () => ({ home: { name: "home", root: "home", folder: `${run}/users/_anon` } }),
        });
        const respond = scriptTurns([[
            { tools: [{ name: "bash", args: { command: `pwd; cat '${home}/notes.txt'; echo written > '${home}/new.txt'; echo work > here.txt`, description: "use both folders" } }] },
            (_body, position) => ({ content: position.toolResults.join("") }),
        ]]);
        try {
            await withScriptedModel(getEnv(), { respond, worker: { workspaceProvider: folders } }, async ({ client, qualifiedModel }) => {
                const session = await client.createSession({ sessionId: randomUUID(), model: qualifiedModel, workspace: { root: "git", folder: "work" } });
                expect(await session.sendAndWait("use both folders", TIMEOUT)).toContain(`${work}\nfrom the home\n`);
                expect(fs.readFileSync(path.join(home, "new.txt"), "utf8")).toBe("written\n");
                expect(fs.readFileSync(path.join(work, "here.txt"), "utf8")).toBe("work\n");
            });
        } finally {
            fs.rmSync(path.join(homes, run), { recursive: true, force: true });
            fs.rmSync(base, { recursive: true, force: true });
        }
    });
});
