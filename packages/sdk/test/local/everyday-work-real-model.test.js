/**
 * What only a real model can show about its tools: with the descriptions and the prompt that it gets, it does everyday work
 * to the end. The tools run on the Worker, or in a sandbox in the place pass (test/helpers/place).
 *
 * The files on the disk and the server decide, never the words of the model. Each case is one sample of the default model.
 * The file runs in the suite's real-model step (test/real-model-files.json).
 *
 * Run: npx vitest run --config vitest.suite.config.js --project real-model test/local/everyday-work-real-model.test.js
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createCatalog } from "../helpers/cms-helpers.js";
import { preflightChecks, useSuiteEnv } from "../helpers/local-env.js";
import { TEST_GPT_MODEL } from "../helpers/fixtures.js";
import { withClient } from "../helpers/local-workers.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 300_000;
const freePort = () => new Promise((done) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });
const listens = (port) => new Promise((done) => { const s = net.connect(port, "127.0.0.1"); s.on("connect", () => { s.destroy(); done(true); }).on("error", () => done(false)); });
const testsPass = (dir) => {
    const { NODE_OPTIONS: _options, NODE_TEST_CONTEXT: _context, ...env } = process.env;
    try { execFileSync(process.execPath, ["--test"], { cwd: dir, stdio: "pipe", env }); return true; } catch { return false; }
};

/** Each task: the files at the start, what the person writes, and what must be true at the end. */
const TASKS = {
    "fixes a bug until the tests pass": {
        files: {
            "package.json": '{ "name": "cart", "type": "module" }\n',
            "cart.js": "export function total(items) {\n    let sum = 0;\n    for (let i = 1; i < items.length; i++) sum += items[i].price * items[i].count;\n    return sum;\n}\n\nexport function discount(sum, percent) {\n    return sum - percent;\n}\n",
            "cart.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { discount, total } from "./cart.js";\n\ntest("total counts each item", () => assert.equal(total([{ price: 2, count: 3 }, { price: 5, count: 1 }]), 11));\ntest("discount is in percent", () => assert.equal(discount(200, 10), 180));\n',
        },
        messages: () => ["The tests of this project fail. Run them with `node --test`, fix the code, not the tests, and run them again until they pass."],
        check: ({ read, dir, task }) => { expect(read("cart.test.js")).toBe(task.files["cart.test.js"]); expect(testsPass(dir), "the tests pass").toBe(true); },
    },
    "renames a function in all files": {
        files: {
            "src/a.js": "export function loadUser(id) { return { id }; }\n",
            "src/b.js": 'import { loadUser } from "./a.js";\nexport const first = () => loadUser(1);\n',
            "src/deep/c.js": 'import { loadUser } from "../a.js";\n// loadUser is slow\nexport const both = () => [loadUser(1), loadUser(2)];\n',
            "README.md": "Call `loadUser(id)`.\n",
            "notes.txt": "reloadUserList must keep its name\n",
        },
        messages: () => ["Rename the function loadUser to fetchUser everywhere in this project, also in the comments and in the README. Do not change any other name."],
        check: ({ read, task }) => {
            for (const name of Object.keys(task.files)) expect(read(name), name).toBe(task.files[name].replaceAll(/\bloadUser\b/g, "fetchUser"));
        },
    },
    "starts a server in the background, asks it, and stops it": {
        files: { "server.mjs": 'import http from "node:http";\nhttp.createServer((_request, response) => response.end("pear-" + process.pid)).listen(Number(process.argv[2]), "127.0.0.1", () => console.log("ready"));\nsetTimeout(() => process.exit(), 300_000);\n' },
        messages: (port) => [`Start \`node server.mjs ${port}\` in the background. Then get http://127.0.0.1:${port}/ with curl and write exactly the answer into answer.txt. Leave the server running.`,
            "Stop the server now, and write the word stopped into state.txt when it no longer answers."],
        between: async ({ port }) => { expect(await listens(port), "the server runs on after the turn").toBe(true); },
        check: async ({ read, port }) => { expect(read("answer.txt").trim()).toMatch(/^pear-\d+$/); expect(await listens(port), "the server has ended").toBe(false); expect(read("state.txt").trim()).toBe("stopped"); },
    },
    "reads why a command fails": {
        files: { "deploy.sh": '#!/bin/bash\necho "checking"\necho "E42: the region is not set" >&2\nexit 7\n' },
        messages: () => ["Run `bash deploy.sh` once. Write a file result.json with the fields exitCode (a number) and error (the text that the script wrote to stderr). Do not change the script."],
        check: ({ read, task }) => { const { exitCode, error } = JSON.parse(read("result.json")); expect([exitCode, error.trim()]).toEqual([7, "E42: the region is not set"]); expect(read("deploy.sh")).toBe(task.files["deploy.sh"]); },
    },
    "finds one line in a long output": {
        files: { "log.mjs": 'for (let i = 1; i <= 6000; i++) console.log(i === 3417 ? "line 3417 ERROR disk plum-81 is full" : `line ${i} ok, nothing to see here at all`);\n' },
        messages: () => ["`node log.mjs` prints a long log. One line has an error. Write only the name of the disk in that line into disk.txt."],
        check: ({ read }) => { expect(read("disk.txt").trim()).toBe("plum-81"); },
    },
    "goes on with its work in the next message": {
        files: { "data.csv": "name,amount\nann,10\nbob,25\nann,5\nbob,1\ncyd,7\n" },
        messages: () => ["Write a script sum.mjs that reads data.csv and prints one line for each name with its total, for example `ann 15`, sorted by name. Run it.",
            "Now let the script write the same lines into totals.txt instead, with the largest total first, and run it again."],
        check: ({ read }) => { expect(read("totals.txt").trim().split(/\r?\n/)).toEqual(["bob 26", "ann 15", "cyd 7"]); },
    },
};

describe("everyday work of a real model", () => {
    beforeAll(async () => { await preflightChecks(); });

    it.each(Object.keys(TASKS))("%s", { timeout: TIMEOUT }, async (name) => {
        const task = TASKS[name];
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-work-")));
        const dir = path.join(root, "project");
        for (const [file, text] of Object.entries(task.files)) {
            fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
            fs.writeFileSync(path.join(dir, file), text);
        }
        const port = await freePort();
        const seen = { dir, port, task, read: (file) => fs.readFileSync(path.join(dir, file), "utf8") };
        const catalog = await createCatalog(getEnv());
        let ok = false;
        let sessionId = null;
        try {
            await withClient(getEnv(), { worker: { workspaceRoots: [{ name: "a", path: root }] } }, async (client) => {
                const session = await client.createSession({ sessionId: randomUUID(), model: TEST_GPT_MODEL, workspace: { root: "a", folder: "project" } });
                sessionId = session.sessionId;
                for (const [index, message] of task.messages(port).entries()) {
                    if (index > 0) await task.between?.(seen);
                    await session.sendAndWait(message, TIMEOUT - 30_000);
                }
                await task.check(seen);
                ok = true;
            });
        } finally {
            if (!ok && sessionId) {
                const events = await catalog.getSessionEvents(sessionId, 0, 2_000);
                for (const { eventType, data } of events) {
                    if (["assistant.message", "tool.execution_start", "tool.execution_complete"].includes(eventType)) console.log(eventType, JSON.stringify(data).slice(0, 700));
                }
            }
            await catalog.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
