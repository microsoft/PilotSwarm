import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runScriptNode } from "../../dist/workflow/runner.js";

const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

async function withTempEnv(dir, fn) {
    const keys = ["TMPDIR", "TEMP", "TMP"];
    const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) process.env[key] = dir;
    try {
        return await fn();
    } finally {
        for (const key of keys) {
            if (prior[key] === undefined) delete process.env[key];
            else process.env[key] = prior[key];
        }
    }
}

test("a workflow script starts and runs when os.tmpdir() traverses an ancestor symlink (macOS /var -> /private/var layout)", async () => {
    const realBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workflow-symlink-tmpdir-")));
    try {
        const realParent = path.join(realBase, "private", "var", "folders", "ab");
        fs.mkdirSync(realParent, { recursive: true });
        const varLink = path.join(realBase, "var");
        fs.symlinkSync(path.join(realBase, "private", "var"), varLink, LINK_TYPE);
        const linkedTmp = path.join(varLink, "folders", "ab");

        const result = await withTempEnv(linkedTmp, () => runScriptNode({
            sessionId: "symlink-tmpdir-ancestor",
            node: {
                id: "probe",
                timeoutSeconds: 20,
                source: `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
fs.writeFileSync("scratch.txt", String(context.inputs.value));
const scratch = fs.readFileSync("scratch.txt", "utf8");
const viaTmpdir = fs.readFileSync(path.join(os.tmpdir(), "scratch.txt"), "utf8");
const tool = await callTool("echo", { value: context.inputs.value });
await setResult("done", {
    cwd: process.cwd(),
    env: {
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        TMPDIR: process.env.TMPDIR,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
    },
    scratch,
    viaTmpdir,
    tool,
});
`,
            },
            context: { inputs: { value: 42 }, input: null },
            callTool: async (call) => ({ pong: call.arguments.value }),
        }));

        assert.equal(result.outcome, "done", JSON.stringify(result));
        assert.equal(result.exitCode, 0);
        assert.equal(result.resultSource, "reported");
        assert.equal(path.dirname(result.output.cwd), realParent);
        assert.ok(path.basename(result.output.cwd).startsWith("pilotswarm-script-"));
        assert.equal(result.output.env.HOME, result.output.cwd);
        assert.equal(result.output.env.USERPROFILE, result.output.cwd);
        assert.equal(result.output.env.TMPDIR, result.output.cwd);
        assert.equal(result.output.env.TEMP, result.output.cwd);
        assert.equal(result.output.env.TMP, result.output.cwd);
        assert.equal(result.output.scratch, "42");
        assert.equal(result.output.viaTmpdir, "42");
        assert.deepEqual(result.output.tool, { pong: 42 });
        assert.equal(fs.existsSync(result.output.cwd), false, "ephemeral work directory must be cleaned up");
    } finally {
        fs.rmSync(realBase, { recursive: true, force: true });
    }
});

test("a workflow script resolves chained symlinks in os.tmpdir() before starting", async () => {
    const realBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workflow-symlink-chain-")));
    try {
        const realTarget = path.join(realBase, "real", "deep");
        fs.mkdirSync(realTarget, { recursive: true });
        const link1 = path.join(realBase, "link1");
        fs.symlinkSync(path.join(realBase, "real"), link1, LINK_TYPE);
        const link2 = path.join(realBase, "link2");
        fs.symlinkSync(path.join(link1, "deep"), link2, LINK_TYPE);

        const result = await withTempEnv(link2, () => runScriptNode({
            sessionId: "symlink-tmpdir-chain",
            node: {
                id: "probe",
                timeoutSeconds: 20,
                source: `await setResult("done", { cwd: process.cwd() });`,
            },
            callTool: async () => null,
        }));

        assert.equal(result.outcome, "done", JSON.stringify(result));
        assert.equal(result.exitCode, 0);
        assert.equal(path.dirname(result.output.cwd), realTarget);
        assert.equal(fs.existsSync(result.output.cwd), false, "ephemeral work directory must be cleaned up");
    } finally {
        fs.rmSync(realBase, { recursive: true, force: true });
    }
});

test("sandbox guardrails stay enforced when os.tmpdir() traverses a symlink", async () => {
    const realBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workflow-symlink-guard-")));
    try {
        const realParent = path.join(realBase, "private", "var", "folders", "ab");
        const siblingDir = path.join(realParent, "sibling");
        fs.mkdirSync(siblingDir, { recursive: true });
        const siblingReal = path.join(siblingDir, "secret.txt");
        fs.writeFileSync(siblingReal, "top-secret");

        const varLink = path.join(realBase, "var");
        fs.symlinkSync(path.join(realBase, "private", "var"), varLink, LINK_TYPE);
        const linkedTmp = path.join(varLink, "folders", "ab");
        const siblingViaLink = path.join(linkedTmp, "sibling", "secret.txt");

        const result = await withTempEnv(linkedTmp, () => runScriptNode({
            sessionId: "symlink-tmpdir-guard",
            node: {
                id: "probe",
                timeoutSeconds: 20,
                source: `
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
fs.writeFileSync("inside.txt", "ok");
const inside = fs.readFileSync("inside.txt", "utf8");
const viaLinkSelf = path.join(${JSON.stringify(linkedTmp)}, path.basename(process.cwd()), "inside.txt");
const escapeFile = path.join(path.dirname(process.cwd()), "escape.txt");
const codes = [];
for (const probe of [
    () => fs.readFileSync(${JSON.stringify(siblingReal)}, "utf8"),
    () => fs.readFileSync(${JSON.stringify(siblingViaLink)}, "utf8"),
    () => fs.readFileSync(viaLinkSelf, "utf8"),
    () => fs.writeFileSync(escapeFile, "nope"),
    () => cp.spawnSync(process.execPath, ["-e", "0"]),
]) {
    try {
        const out = probe();
        codes.push(out && out.error ? out.error.code : "unexpected-success");
    } catch (error) {
        codes.push(error.code);
    }
}
await setResult("done", { inside, codes });
`,
            },
            callTool: async () => null,
        }));

        assert.equal(result.outcome, "done", JSON.stringify(result));
        assert.equal(result.exitCode, 0);
        assert.deepEqual(result.output, {
            inside: "ok",
            codes: [
                "ERR_ACCESS_DENIED",
                "ERR_ACCESS_DENIED",
                "ERR_ACCESS_DENIED",
                "ERR_ACCESS_DENIED",
                "ERR_ACCESS_DENIED",
            ],
        });
        assert.equal(fs.existsSync(path.join(realParent, "escape.txt")), false);
    } finally {
        fs.rmSync(realBase, { recursive: true, force: true });
    }
});
