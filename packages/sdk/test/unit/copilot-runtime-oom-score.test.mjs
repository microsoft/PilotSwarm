import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { CopilotRuntimeMonitor } from "../../dist/copilot-runtime-monitor.js";
import { parseOomScoreAdj, setRuntimeOomScoreAdj } from "../../dist/oom-score.js";
import { resolveCopilotRuntimeOomScoreAdj } from "../../dist/worker.js";

const IDLE = "setInterval(() => {}, 1000)";
const RUNTIME_ARGS = ["--", "--headless", "--stdio"];

function exited(child) {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return once(child, "exit");
}

function processes(t) {
    const children = [];
    t.after(() => {
        for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    return (args, options = { stdio: "ignore" }) => {
        const child = spawn(process.execPath, args, options);
        children.push(child);
        return child;
    };
}

function captureWarnings(t) {
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
    t.after(() => { console.warn = warn; });
    return warnings;
}

function host(overrides = {}) {
    const writes = [];
    const warnings = [];
    return {
        writes,
        warnings,
        platform: "linux",
        selfPid: 100,
        write: (path, data) => { writes.push([path, data]); },
        warn: (message) => { warnings.push(message); },
        ...overrides,
    };
}

test("issue 441: the runtime's oom_score_adj is a whole number from -1000 to 1000, else unset with a warning", (t) => {
    const warnings = captureWarnings(t);
    for (const [raw, value] of [[1000, 1000], [-1000, -1000], [0, 0], ["500", 500], [" -7 ", -7], ["0", 0]]) {
        assert.equal(parseOomScoreAdj(raw), value, `parse ${JSON.stringify(raw)}`);
        assert.equal(resolveCopilotRuntimeOomScoreAdj(undefined, raw), value, `env ${JSON.stringify(raw)}`);
        assert.equal(resolveCopilotRuntimeOomScoreAdj(raw, undefined), value, `option ${JSON.stringify(raw)}`);
    }
    assert.equal(warnings.length, 0);

    for (const unset of [undefined, null, ""]) {
        assert.equal(resolveCopilotRuntimeOomScoreAdj(undefined, unset), undefined);
        assert.equal(resolveCopilotRuntimeOomScoreAdj(unset, undefined), undefined);
    }
    assert.equal(warnings.length, 0, "unset is not a warning");

    const junk = [1001, -1001, 1.5, Number.NaN, Infinity, "1001", "1.5", "1e3", "abc", "+5", true, {}];
    for (const raw of junk) {
        assert.equal(parseOomScoreAdj(raw), undefined, `parse ${String(raw)}`);
        assert.equal(resolveCopilotRuntimeOomScoreAdj(undefined, raw), undefined, `env ${String(raw)}`);
    }
    assert.equal(warnings.length, junk.length, "each invalid value warns once");
    assert.match(warnings[0], /PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ=1001/);

    assert.equal(resolveCopilotRuntimeOomScoreAdj(0, "1000"), 0, "the option wins over the environment, and 0 is a value");
    assert.equal(resolveCopilotRuntimeOomScoreAdj(2000, "1000"), undefined, "an invalid option does not fall back to the environment");
    assert.match(warnings.at(-1), /copilotRuntimeOomScoreAdj=2000/);
});

test("issue 441: the score is written to the runtime's /proc file on Linux only, and never to this process", () => {
    const ok = host();
    assert.equal(setRuntimeOomScoreAdj(4321, 1000, ok), true);
    assert.deepEqual(ok.writes, [["/proc/4321/oom_score_adj", "1000"]]);

    for (const [pid, platform] of [[4321, "darwin"], [4321, "win32"], [100, "linux"], [1, "linux"], [0, "linux"], [undefined, "linux"], [1.5, "linux"]]) {
        const skipped = host({ platform });
        assert.equal(setRuntimeOomScoreAdj(pid, 1000, skipped), false, `pid ${pid} on ${platform}`);
        assert.deepEqual(skipped.writes, []);
        assert.deepEqual(skipped.warnings, []);
    }
});

test("issue 441: a failed write warns once and leaves the runtime as it was", () => {
    for (const code of ["EACCES", "ENOENT"]) {
        const failing = host({ write: () => { throw Object.assign(new Error(`${code}: denied`), { code }); } });
        assert.equal(setRuntimeOomScoreAdj(4321, -500, failing), false);
        assert.equal(failing.warnings.length, 1);
        assert.match(failing.warnings[0], new RegExp(`oom_score_adj -500 on Copilot runtime pid 4321 \\(${code}\\)`));
    }
});

test("issue 441: the monitor scores only its client's runtime, and the exit carries the score", async (t) => {
    const start = processes(t);
    const written = [];
    let configured = 1000;
    const monitor = new CopilotRuntimeMonitor(() => {}, undefined, {
        runtimeOomScoreAdj: () => configured,
        setOomScoreAdj: (pid, value) => { written.push([pid, value]); return true; },
    });
    start(["-e", IDLE, ...RUNTIME_ARGS]);
    const client = {};
    let tool;
    let runtime;
    await monitor.start(client, async () => {
        tool = start(["-e", IDLE]);
        runtime = start(["-e", IDLE, ...RUNTIME_ARGS]);
    });
    assert.deepEqual(written, [[runtime.pid, 1000]], "not the tool, and not a runtime spawned outside the start");
    const watch = monitor.watch(client);
    runtime.kill("SIGKILL");
    await exited(runtime);
    assert.equal(watch.exit().oomScoreAdj, 1000);
    assert.notEqual(tool.pid, runtime.pid);

    configured = undefined;
    const unset = {};
    let second;
    await monitor.start(unset, async () => { second = start(["-e", IDLE, ...RUNTIME_ARGS]); });
    assert.equal(written.length, 1, "unset writes nothing");
    second.kill("SIGKILL");
    await exited(second);
    assert.equal("oomScoreAdj" in monitor.watch(unset).exit(), false);
});

test("issue 441: a score the kernel refused is not reported, and a throwing writer does not break the start", async (t) => {
    const start = processes(t);
    for (const setOomScoreAdj of [() => false, () => { throw new Error("boom"); }]) {
        const monitor = new CopilotRuntimeMonitor(() => {}, undefined, { runtimeOomScoreAdj: () => -1000, setOomScoreAdj });
        const client = {};
        let runtime;
        await monitor.start(client, async () => { runtime = start(["-e", IDLE, ...RUNTIME_ARGS]); });
        assert.equal(monitor.pid(client), runtime.pid);
        runtime.kill("SIGKILL");
        await exited(runtime);
        assert.equal(monitor.watch(client).exit().oomScoreAdj, undefined);
    }
});

const score = (pid) => Number(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8").trim());

test("issue 441 (Linux): the kernel gives the runtime and the tools it starts the score; this process keeps its own", { skip: process.platform !== "linux" }, async (t) => {
    const start = processes(t);
    const own = score("self");
    // Raising a score needs no privilege; 1000 is above any score this process can have, unless it is already 1000.
    const target = own === 1000 ? 999 : 1000;
    const SPAWNS_TOOL = `process.stdin.once("data", () => {
        const tool = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { stdio: "ignore" });
        process.stdout.write(tool.pid + "\\n");
    }); ${IDLE}`;
    const runtimes = [];
    for (const configured of [target, undefined]) {
        const monitor = new CopilotRuntimeMonitor(() => {}, undefined, { runtimeOomScoreAdj: () => configured });
        const client = {};
        let runtime;
        await monitor.start(client, async () => {
            runtime = start(["-e", SPAWNS_TOOL, ...RUNTIME_ARGS], { stdio: ["pipe", "pipe", "ignore"] });
        });
        runtime.stdin.write("go\n");
        const [line] = await once(runtime.stdout, "data");
        const toolPid = Number(String(line).trim());
        t.after(() => { try { process.kill(toolPid, "SIGKILL"); } catch {} });
        runtimes.push({ configured, runtime: score(runtime.pid), tool: score(toolPid) });
    }
    assert.deepEqual(runtimes, [
        { configured: target, runtime: target, tool: target },
        { configured: undefined, runtime: own, tool: own },
    ]);
    assert.equal(score("self"), own, "the worker's own score is unchanged");
});
