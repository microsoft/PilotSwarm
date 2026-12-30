/** Setup file of the place pass (plugin.mjs): changes the classes of a test file, and removes its sandboxes at its end. */
import fs, { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { relative, sep } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { adapt, counts, OWNER, provider } from "./place.mjs";
import { handOver } from "./plugin.mjs";

let usesPilotSwarm = false;
globalThis.__psTestPlace = { adapt: (name, Class) => { usesPilotSwarm = true; adapt(name, Class); } };

// A network file system remembers the size of a file for seconds, so a test that looks twice would see no change while a
// command in a sandbox still writes. It asks the server again when a file is opened.
const { statSync } = fs;
const temporary = realpathSync(tmpdir()) + sep;
fs.statSync = (file, options) => {
    if (String(file).startsWith(temporary)) try { fs.closeSync(fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)); } catch { /* statSync says what is wrong. */ }
    return statSync(file, options);
};
syncBuiltinESMExports();

// A test forks its Worker processes with the arguments of this one.
process.execArgv.push("--import", new URL("./child.mjs", import.meta.url).href);

// The plugin does not see what Node itself loads, such as the SDK of a portal that a test starts.
registerHooks({
    load(url, context, nextLoad) {
        const module = nextLoad(url, context);
        const line = module.source ? handOver(url) : null;
        return line ? { ...module, source: String(module.source) + line } : module;
    },
});

// The provider loads its code here and not in its first call, which has a time limit. The file has set its module mocks before.
beforeAll(async () => { if (usesPilotSwarm) await provider.ready?.(); });

const { continuedSandboxes, owners, sharedFolder, workerOnly } = JSON.parse(readFileSync(new URL("../../place-pass-files.json", import.meta.url), "utf8"));
const fileOf = (testPath) => relative(process.cwd(), testPath);
const runsConcurrently = (task) => Boolean(task.concurrent) || (task.tasks ?? []).some(runsConcurrently);
const fullName = (task) => [task.suite?.name && fullName(task.suite), task.name].filter(Boolean).join(" ");
const testNames = (task) => (task.tasks ? task.tasks.flatMap(testNames) : [task.name]);
/** The module may remove the sandboxes of one test at its end, but not where tests overlap or continue each other. */
const endsWithTest = ({ file }) => !runsConcurrently(file) && !continuedSandboxes.includes(fileOf(file.filepath));

// The hooks of a setup file run before the other beforeEach hooks of a test, and after its other afterEach hooks.
beforeEach(async ({ task, skip }) => {
    const reasons = Object.entries(workerOnly[fileOf(task.file.filepath)] ?? {});
    const gone = reasons.filter(([name]) => !testNames(task.file).some((test) => test.startsWith(name)));
    if (gone.length) throw new Error(`test/place-pass-files.json names tests that do not exist: ${gone.map(([name]) => name).join(" | ")}`);
    const [, reason] = reasons.find(([name]) => task.name.startsWith(name)) ?? [];
    if (reason) skip(reason);
    counts.test = runsConcurrently(task.file) ? null : task.id;
    process.env.PS_TEST_PLACE_TEST = counts.test ? fullName(task) : "";
    OWNER.subject = owners[fileOf(task.file.filepath)] ?? "place-pass";
    if (sharedFolder.includes(fileOf(task.file.filepath))) process.env.PS_TEST_PLACE_FOLDER = realpathSync(tmpdir());
    if (endsWithTest(task)) await provider.startOfTest?.();
});
afterEach(async ({ task }) => {
    counts.test = null;
    process.env.PS_TEST_PLACE_TEST = "";
    if (endsWithTest(task)) await provider.endOfTest?.();
});

afterAll(async () => {
    await provider.shutdownAll?.();
    delete process.env.PS_TEST_PLACE_FOLDER;
    const report = process.env.PS_TEST_PLACE_REPORT;
    if (!report) return;
    const tests = [...counts.tests.values()].filter(({ dedicated, worker, calls }) => dedicated || worker || Object.keys(calls).length);
    appendFileSync(report, `${JSON.stringify({ file: fileOf(expect.getState().testPath), acquires: counts.acquires, sandboxes: counts.sandboxes.size, ...(counts.continued ? { continued: true } : {}), tests })}\n`);
});
