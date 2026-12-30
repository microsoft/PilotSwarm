/** The answers and the result of a script, without a process: a sandbox runs the process somewhere else. */
import test from "node:test";
import assert from "node:assert/strict";
import { ScriptAnswers } from "../../dist/workflow/script-answers.js";
import { WorkflowPackageToolError } from "../../dist/workflow/package-pins.js";
import { findReservedPackageToolName } from "../../dist/reserved-tool-names.js";

const NODE = { id: "check", source: "", timeoutSeconds: 60 };
const END = { exitCode: 0, stdoutTail: "", stderrTail: "", stderrCut: false, failurePipe: "" };

test("the last reported result counts, before the output and the exit code", async () => {
    const answers = new ScriptAnswers(NODE, async call => ({ asked: call }));
    assert.deepEqual(await answers.answer("/tool", { name: "bash", arguments: { command: "ls" } }),
        { status: 200, body: { ok: true, result: { asked: { name: "bash", arguments: { command: "ls" } } } } });
    assert.equal((await answers.answer("/result", { outcome: "first", output: 1 })).status, 200);
    assert.equal((await answers.answer("/result", { outcome: "second", output: { n: 2 } })).status, 200);
    const result = answers.result({ ...END, exitCode: 3, stdoutTail: '{"outcome":"printed"}\n', stderrTail: "warn", stderrCut: true });
    assert.deepEqual({ ...result, durationMs: 0, toolCalls: result.toolCalls.map(({ name, ok }) => ({ name, ok })) }, {
        outcome: "second", output: { n: 2 }, resultSource: "reported", exitCode: 3, durationMs: 0, stdoutTail: '{"outcome":"printed"}\n',
        stderrTail: "warn", stderrCut: true, toolCalls: [{ name: "bash", ok: true }] });
    assert.equal(answers.result({ ...END, stopped: "cancelled" }).resultSource, "cancelled");
    assert.deepEqual(answers.result({ ...END, stopped: "timeout" }).output, { timeoutSeconds: 60 });
});

test("after the stop, a script gets no new tool call", async () => {
    let called = 0;
    const answers = new ScriptAnswers(NODE, async () => { called += 1; });
    answers.stop();
    assert.equal((await answers.answer("/tool", { name: "bash" })).status, 409);
    assert.equal(called, 0);
});

test("only an identity that the answers issued names the failure of a package tool", async () => {
    const failure = new WorkflowPackageToolError("package_tool", { package: "tools", version: "1.0.0", revision: "r1", reason: "deleted" });
    const answers = new ScriptAnswers(NODE, async () => { throw failure; });
    const { body } = await answers.answer("/tool", { name: "package_tool" });
    assert.match(body.failureId, /^[0-9a-f]{32}$/);
    assert.equal(answers.result({ ...END, exitCode: 1, failurePipe: `${"0".repeat(32)}\n` }).toolFailure, undefined);
    assert.deepEqual(answers.result({ ...END, exitCode: 1, failurePipe: `${body.failureId}\n` }).toolFailure, { message: failure.message, details: failure.details });
});

test("no tool can take the name of the call that runs a script", () => {
    assert.equal(findReservedPackageToolName(["workflow_script"], [], []), "workflow_script");
});
