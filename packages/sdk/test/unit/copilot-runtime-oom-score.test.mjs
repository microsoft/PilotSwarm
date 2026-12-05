import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { CopilotRuntimeMonitor } from "../../dist/copilot-runtime-monitor.js";
import { oomScorePreferenceWarning, parseOomScoreAdj, readOwnOomScoreAdj, RuntimeOomScoreSetter, writeExistingFile } from "../../dist/oom-score.js";
import { resolveCopilotRuntimeOomScoreAdj } from "../../dist/worker.js";

const IDLE = "setInterval(() => {}, 1000)";
const RUNTIME_ARGS = ["--", "--headless", "--stdio"];
const ENV = "PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ";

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

function withoutEnv(t) {
    const saved = process.env[ENV];
    delete process.env[ENV];
    t.after(() => {
        if (saved === undefined) delete process.env[ENV];
        else process.env[ENV] = saved;
    });
}

/** A fake Linux host: this process is pid 100 in its own PID namespace, with oom_score_adj 0. */
function host(overrides = {}) {
    const writes = [];
    const warnings = [];
    const reads = [];
    const files = { "/proc/self/status": "Name:\tnode\nNStgid:\t100\nNSpid:\t100\n", "/proc/self/oom_score_adj": "0\n", ...overrides.files };
    return {
        writes,
        warnings,
        reads,
        platform: "linux",
        selfPid: 100,
        read: (path) => {
            reads.push(path);
            const content = files[path];
            if (content instanceof Error) throw content;
            if (content === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
            return content;
        },
        write: (path, data) => { writes.push([path, data]); },
        warn: (message) => { warnings.push(message); },
        ...overrides,
    };
}

test("issue 441: the runtime's oom_score_adj is a whole number from -999 to 1000, else unset with a warning", (t) => {
    withoutEnv(t);
    const warnings = captureWarnings(t);
    for (const [raw, value] of [[1000, 1000], [-999, -999], [0, 0], [-0, 0], ["500", 500], [" -7 ", -7], ["0", 0], ["-0", 0]]) {
        assert.ok(Object.is(parseOomScoreAdj(raw), value), `parse ${JSON.stringify(raw)}`);
        assert.ok(Object.is(resolveCopilotRuntimeOomScoreAdj(undefined, raw), value), `env ${JSON.stringify(raw)}`);
        assert.ok(Object.is(resolveCopilotRuntimeOomScoreAdj(raw, undefined), value), `option ${JSON.stringify(raw)}`);
    }
    assert.equal(warnings.length, 0);

    for (const unset of [undefined, null, "", "   "]) {
        assert.equal(resolveCopilotRuntimeOomScoreAdj(undefined, unset), undefined);
        assert.equal(resolveCopilotRuntimeOomScoreAdj(unset, undefined), undefined);
    }
    assert.equal(warnings.length, 0, "unset is not a warning");

    const throwing = { toString() { throw new Error("no string"); } };
    const junk = [1001, -1000, -1001, 1.5, Number.NaN, Infinity, "1001", "-1000", "1.5", "1e3", "abc", "+5", true, {}, 10n, throwing];
    for (const raw of junk) {
        assert.equal(parseOomScoreAdj(raw), undefined, `parse ${typeof raw}`);
        assert.equal(resolveCopilotRuntimeOomScoreAdj(undefined, raw), undefined, `env ${typeof raw}`);
    }
    assert.equal(warnings.length, junk.length, "each invalid value warns once");
    assert.match(warnings[0], new RegExp(`${ENV}=1001`));
    assert.match(warnings[1], new RegExp(`${ENV}=-1000: expected a whole number from -999 to 1000`), "-1000 (OOM-immune) is refused");

    assert.equal(resolveCopilotRuntimeOomScoreAdj(0, "1000"), 0, "the option wins over the environment, and 0 is a value");
    assert.equal(resolveCopilotRuntimeOomScoreAdj(null, "1000"), undefined, "a null option is unset and does not fall back");
    assert.equal(resolveCopilotRuntimeOomScoreAdj("", "1000"), undefined, "an empty option is unset too (not documented; pinned so a change is deliberate)");
    assert.equal(resolveCopilotRuntimeOomScoreAdj(2000, "1000"), undefined, "an invalid option does not fall back to the environment");
    assert.match(warnings.at(-1), /copilotRuntimeOomScoreAdj=2000/);
});

test("issue 441: the resolver reads the real environment variable", (t) => {
    withoutEnv(t);
    const warnings = captureWarnings(t);
    assert.equal(resolveCopilotRuntimeOomScoreAdj(undefined), undefined);
    process.env[ENV] = "1000";
    assert.equal(resolveCopilotRuntimeOomScoreAdj(undefined), 1000);
    process.env[ENV] = "junk";
    assert.equal(resolveCopilotRuntimeOomScoreAdj(undefined), undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`ignoring ${ENV}="junk"`));
});

test("issue 441: the score is written to the runtime's existing /proc file on Linux only, and never to this process", () => {
    const ok = host();
    assert.equal(new RuntimeOomScoreSetter(ok).set(4321, 1000), true);
    assert.deepEqual(ok.writes, [["/proc/4321/oom_score_adj", "1000"]]);

    for (const [pid, platform] of [[4321, "darwin"], [4321, "win32"], [100, "linux"], [1, "linux"], [0, "linux"], [undefined, "linux"], [1.5, "linux"]]) {
        const skipped = host({ platform });
        assert.equal(new RuntimeOomScoreSetter(skipped).set(pid, 1000), false, `pid ${pid} on ${platform}`);
        assert.deepEqual(skipped.writes, []);
        assert.deepEqual(skipped.warnings, []);
    }

    const invalid = host();
    assert.equal(new RuntimeOomScoreSetter(invalid).set(4321, -1000), false);
    assert.deepEqual(invalid.writes, []);
    assert.match(invalid.warnings[0], /pid 4321 \(invalid value -1000\)/);
    const unprintable = host();
    assert.equal(new RuntimeOomScoreSetter(unprintable).set(4321, Object.create(null)), false);
    assert.match(unprintable.warnings[0], /pid 4321 \(invalid value unprintable object\)/);
});

test("issue 441: writeExistingFile neither creates nor truncates a file", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "oom-score-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const missing = join(dir, "missing");
    assert.throws(() => writeExistingFile(missing, "1000"), { code: "ENOENT" });
    assert.equal(existsSync(missing), false);
    const existing = join(dir, "existing");
    writeFileSync(existing, "abcdefgh");
    writeExistingFile(existing, "1000");
    assert.equal(readFileSync(existing, "utf8"), "1000efgh");
});

test("issue 441: the score is written only when /proc is this worker's own PID namespace, checked before every write", () => {
    const fine = host();
    const setter = new RuntimeOomScoreSetter(fine);
    assert.equal(setter.set(4321, 1000), true);
    assert.equal(setter.set(4322, 1000), true);
    assert.equal(fine.reads.filter((path) => path === "/proc/self/status").length, 2, "not cached");
    assert.equal(fine.reads.filter((path) => path === "/proc/self/oom_score_adj").length, 2, "the worker's own score is not cached either");

    for (const [label, status] of [
        ["nested namespace", "NStgid:\t4567\t100\n"],
        ["equal numbers, two namespaces", "NStgid:\t100\t100\n"],
        ["another pid", "NStgid:\t101\n"],
        ["no NStgid", "Name:\tnode\nPid:\t100\n"],
        ["unreadable", Object.assign(new Error("EACCES: denied"), { code: "EACCES" })],
    ]) {
        const other = host({ files: { "/proc/self/status": status } });
        assert.equal(new RuntimeOomScoreSetter(other).set(4321, 1000), false, label);
        assert.deepEqual(other.writes, [], label);
        assert.equal(other.warnings.length, 1, label);
        assert.match(other.warnings[0], /\/proc is not this worker's PID namespace/, label);
    }
});

test("issue 441: a score below the worker's own is not written, and with the worker's own score unreadable only 0 or more is", () => {
    const worker500 = host({ files: { "/proc/self/oom_score_adj": "500\n" } });
    const setter = new RuntimeOomScoreSetter(worker500);
    assert.equal(setter.set(4321, 400), false);
    assert.match(worker500.warnings[0], /oom_score_adj 400 on Copilot runtime pid 4321 \(it is below the worker's own score 500\)/);
    assert.equal(setter.set(4321, 500), true, "equal is written");
    assert.equal(setter.set(4321, 1000), true);
    assert.deepEqual(worker500.writes.map(([, data]) => data), ["500", "1000"]);

    const unreadable = host({ files: { "/proc/self/oom_score_adj": new Error("EIO") } });
    const fallback = new RuntimeOomScoreSetter(unreadable);
    assert.equal(fallback.set(4321, -5), false, "an unreadable own score writes only values of 0 or more");
    assert.match(unreadable.warnings[0], /worker's own score is unreadable/);
    assert.equal(fallback.set(4321, 0), true);
    assert.deepEqual(unreadable.writes, [["/proc/4321/oom_score_adj", "0"]]);
});

test("issue 441: repeated write failures are counted, not logged per spawn, and a new reason still warns", () => {
    let code = "EACCES";
    const failing = host({ write: () => { throw Object.assign(new Error(`${code}: denied`), { code }); } });
    const setter = new RuntimeOomScoreSetter(failing);
    for (let i = 0; i < 12; i++) assert.equal(setter.set(4321, 1000), false);
    assert.equal(failing.warnings.length, 2, "the 1st and 10th");
    assert.match(failing.warnings[0], /oom_score_adj 1000 on Copilot runtime pid 4321 \(EACCES\); it keeps its current score\.$/);
    assert.match(failing.warnings[1], /\(EACCES\).*Seen 10 times\./);
    code = "ENOENT";
    setter.set(4321, 1000);
    assert.equal(failing.warnings.length, 3);
    assert.match(failing.warnings[2], /\(ENOENT\)/);

    const odd = host({ write: () => { throw Object.create(null); } });
    assert.equal(new RuntimeOomScoreSetter(odd).set(4321, 1000), false, "a throw that cannot be printed still fails cleanly");
    assert.match(odd.warnings[0], /\(unprintable object\)/);
});

test("issue 441: the worker reads its own score and warns at startup when the runtime would get no preference", () => {
    assert.equal(readOwnOomScoreAdj(host({ files: { "/proc/self/oom_score_adj": " -998\n" } })), -998);
    assert.equal(readOwnOomScoreAdj(host({ files: { "/proc/self/oom_score_adj": new Error("EIO") } })), undefined);
    assert.equal(readOwnOomScoreAdj(host({ platform: "darwin" })), undefined);

    assert.equal(oomScorePreferenceWarning(1000, 0), undefined);
    assert.equal(oomScorePreferenceWarning(1000, undefined), undefined);
    assert.match(oomScorePreferenceWarning(500, 500), /equal to this worker's own oom_score_adj 500: Copilot runtimes get no preference/);
    assert.match(oomScorePreferenceWarning(100, 500), /below this worker's own oom_score_adj 500: it is not written/);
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
    let runtime;
    await monitor.start(client, async () => {
        start(["-e", IDLE]);
        runtime = start(["-e", IDLE, ...RUNTIME_ARGS]);
    });
    assert.deepEqual(written, [[runtime.pid, 1000]], "not the tool, and not a runtime spawned outside the start");
    const watch = monitor.watch(client);
    runtime.kill("SIGKILL");
    await exited(runtime);
    assert.equal(watch.exit().oomScoreAdj, 1000);

    configured = undefined;
    const unset = {};
    let second;
    await monitor.start(unset, async () => { second = start(["-e", IDLE, ...RUNTIME_ARGS]); });
    assert.equal(written.length, 1, "unset writes nothing");
    second.kill("SIGKILL");
    await exited(second);
    assert.equal(monitor.watch(unset).exit().oomScoreAdj, undefined);
});

test("issue 441: a refused score is not reported, and a throwing writer or setting warns without breaking the start or the exit watch", async (t) => {
    const start = processes(t);
    const warnings = captureWarnings(t);
    const variants = [
        { runtimeOomScoreAdj: () => 500, setOomScoreAdj: () => false },
        { runtimeOomScoreAdj: () => 500, setOomScoreAdj: () => { throw new Error("writer boom"); } },
        { runtimeOomScoreAdj: () => { throw new Error("setting boom"); }, setOomScoreAdj: () => true },
        { runtimeOomScoreAdj: () => { throw Object.create(null); }, setOomScoreAdj: () => true },
    ];
    for (const options of variants) {
        const exits = [];
        const monitor = new CopilotRuntimeMonitor((_client, exit) => { exits.push(exit); }, undefined, options);
        const client = {};
        let runtime;
        await monitor.start(client, async () => { runtime = start(["-e", IDLE, ...RUNTIME_ARGS]); });
        assert.equal(monitor.pid(client), runtime.pid);
        const watch = monitor.watch(client);
        runtime.kill("SIGKILL");
        await exited(runtime);
        assert.equal(watch.exit()?.signal, "SIGKILL", "the exit is still observed");
        assert.equal(watch.exit().oomScoreAdj, undefined);
        assert.equal(exits.length, 1);
    }
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], new RegExp("did not set oom_score_adj on Copilot runtime pid \\d+ \\(writer boom\\)"));
    assert.match(warnings[1], /\(setting boom\)/);
    assert.match(warnings[2], /\(unprintable object\)/);
});

const score = (pid) => Number(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8").trim());

test("issue 441 (Linux): the kernel gives the runtime and the tools it starts the score; this process keeps its own", { skip: process.platform !== "linux" }, async (t) => {
    const own = score("self");
    if (own >= 1000) {
        t.skip(`this process already has oom_score_adj ${own}, so no runtime can be scored above it`);
        return;
    }
    const start = processes(t);
    // Raising a score needs no privilege, and 1000 is above this process's own score.
    const target = 1000;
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
        const [line] = await once(runtime.stdout, "data", { signal: AbortSignal.timeout(10_000) });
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
