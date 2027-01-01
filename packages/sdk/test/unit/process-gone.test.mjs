/**
 * ZOMBIE-603: a terminated child whose parent has not collected it yet is a zombie (state Z). It runs nothing, but
 * process.kill(pid, 0) still succeeds on it, so a "the process must be gone" probe built on kill(pid, 0) fails on a
 * child that was killed in time. processGone(pid) reads /proc/<pid>/stat: gone when the pid no longer exists or is a
 * zombie (Z) or dead (X); a running, sleeping or stopped process is not gone. One check, no waiting.
 *
 * Windows CI runs this file (sdk-unit-windows). The fixtures that need Linux (/proc states, sh, SIGSTOP) skip before
 * they spawn anything; the live, collected and missing-pid cases are portable (process.execPath, no /proc reads).
 *
 * Run: node --test test/unit/process-gone.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { processGone, waitForProcessGone } from "../helpers/process-gone.mjs";

const state = (pid) => {
    try { const s = readFileSync(`/proc/${pid}/stat`, "utf8"); return s.slice(s.lastIndexOf(")") + 2).split(" ")[0]; } catch { return null; }
};
const linuxOnly = { skip: process.platform !== "linux" && "needs Linux /proc" };
async function until(predicate, ms = 5_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (predicate()) return true; await new Promise((r) => setTimeout(r, 10)); }
    return predicate();
}

test("a real zombie (killed, not yet collected by its live parent) is gone, though process.kill(pid, 0) still succeeds", linuxOnly, async (t) => {
    // sh starts `sleep 0` in the background, prints its pid, then becomes `sleep 30`, which never collects it.
    const parent = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    t.after(() => { try { parent.kill("SIGKILL"); } catch {} });
    const pid = Number((await new Promise((resolve) => parent.stdout.once("data", resolve))).toString().trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.ok(await until(() => state(pid) === "Z"), `the child became a zombie (state ${state(pid)})`);
    assert.doesNotThrow(() => process.kill(pid, 0), "the old probe sees a zombie as alive");
    assert.equal(processGone(pid), true, "a zombie is gone");
});

test("a live child is not gone; once it exits and is collected it is", async (t) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    t.after(() => { try { child.kill("SIGKILL"); } catch {} });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    assert.equal(processGone(child.pid), false, "a live child is not gone");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(processGone(child.pid), false, "a live child is still not gone");
    child.kill("SIGKILL");
    await exited;
    assert.ok(await until(() => processGone(child.pid)), "collected: gone");
});

test("a sleeping child (state S) or a stopped one (state T) is not gone", linuxOnly, async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
        // Idle on its timer it sleeps (S): not gone.
        assert.ok(await until(() => state(child.pid) === "S"), `sleeping (state ${state(child.pid)})`);
        assert.equal(processGone(child.pid), false, "a sleeping child is not gone");
        child.kill("SIGSTOP");
        assert.ok(await until(() => state(child.pid) === "T"), `stopped (state ${state(child.pid)})`);
        assert.equal(processGone(child.pid), false, "a stopped child is not gone");
    } finally { child.kill("SIGKILL"); }
});

test("a pid that does not exist is gone", () => {
    assert.equal(processGone(2 ** 22 + 12345), true);
});

test("the bounded wait: a zombie is gone at once; a live child is not gone after the bound, with its last /proc state", linuxOnly, async (t) => {
    const parent = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    t.after(() => { try { parent.kill("SIGKILL"); } catch {} });
    const zombie = Number((await new Promise((resolve) => parent.stdout.once("data", resolve))).toString().trim());
    assert.ok(await until(() => state(zombie) === "Z"));
    const started = Date.now();
    assert.deepEqual(await waitForProcessGone(zombie, 2_000), { gone: true, state: "Z" });
    assert.ok(Date.now() - started < 500, "no wait for a zombie");
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    t.after(() => { try { live.kill("SIGKILL"); } catch {} });
    assert.ok(await until(() => state(live.pid) === "S"));
    const before = Date.now();
    const probe = await waitForProcessGone(live.pid, 300);
    assert.equal(probe.gone, false);
    assert.equal(probe.state, "S", "the last state seen is reported");
    assert.ok(Date.now() - before >= 300, "the bound is waited out");
});
