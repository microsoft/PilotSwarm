/**
 * A GPT model edits real files with apply_patch, through a Worker, a client and the default place of the session. For the
 * place pass (test/helpers/place): in a sandbox the patch is the text field `input`. The file on the disk decides, not the call.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { scriptTurns } from "../helpers/scripted-model.mjs";
import { withScriptedModel } from "../helpers/scripted-workers.js";

const TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);
const patch = (...lines) => ({ tools: [{ name: "apply_patch", args: { input: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") } }] });

describe.runIf(process.env.PS_TEST_PLACE)("edits of a GPT model in the default place", () => {
    it("apply_patch changes, adds and deletes files; a wrong call and a patch that does not fit leave the sandbox usable", { timeout: TIMEOUT }, async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-edit-")));
        const file = (name) => path.join(root, "work", name);
        fs.mkdirSync(path.join(root, "work"));
        fs.writeFileSync(file("note.txt"), "old\n");
        fs.writeFileSync(file("gone.txt"), "x\n");
        const answers = [];
        const respond = scriptTurns([[
            patch("*** Update File: note.txt", "@@", "-old", "+new"),
            patch("*** Add File: added.txt", "+first"),
            patch("*** Delete File: gone.txt"),
            { tools: [{ name: "apply_patch", args: { patch: "wrong field" } }] },
            patch("*** Update File: note.txt", "@@", "-is not there", "+x"),
            { tools: [{ name: "bash", args: { command: "cat note.txt added.txt; ls | wc -l", description: "look" } }] },
            (_body, position) => { answers.push(position.toolResults.join("")); return { content: "done" }; },
        ]]);
        try {
            await withScriptedModel(getEnv(), { respond, extraModels: ["gpt-5.4"], worker: { workspaceRoots: [{ name: "a", path: root }] } }, async ({ client, model, qualifiedModel }) => {
                const session = await client.createSession({ sessionId: randomUUID(), model: `${qualifiedModel.split(":")[0]}:gpt-5.4`, workspace: { root: "a", folder: "work" } });
                expect(await session.sendAndWait("edit the files", TIMEOUT)).toBe("done");
                const texts = JSON.stringify(model.sessionRequests("edit the files").at(-1).body.messages);
                expect([fs.readFileSync(file("note.txt"), "utf8"), fs.readFileSync(file("added.txt"), "utf8"), fs.existsSync(file("gone.txt"))], texts.slice(-3000)).toEqual(["new\n", "first\n", false]);
                expect(answers.join("")).toMatch(/new\nfirst\n2\b/);
                expect(texts).toMatch(/one text field|missing required arguments/);
                expect(texts).not.toContain("CALL_OUTCOME_UNKNOWN");
            });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
