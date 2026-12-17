import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as runner from "../../dist/workflow/runner.js";
import { workflowErrorWords, WORKFLOW_ERROR_WORDS_MAX } from "../../dist/workflow/error-words.js";

const RUNNER_URL = new URL("../../dist/workflow/runner.js", import.meta.url).href;

function runSimulatedNode(version, flags = []) {
    const script = `
Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)}, configurable: true });
Object.defineProperty(process, "allowedNodeEnvironmentFlags", { value: new Set(${JSON.stringify(flags)}), configurable: true });
const { runScriptNode, WorkflowExecutionError } = await import(${JSON.stringify(RUNNER_URL)});
let entered = 0;
let caught = null;
let result = null;
try {
    result = await runScriptNode({
        sessionId: "net-flag-test",
        node: { id: "fetch_status", source: "await setResult('done', 1);", timeoutSeconds: 10 },
        callTool: async () => null,
        enter: async (start) => { entered += 1; start({}); return true; },
    });
} catch (error) {
    caught = {
        isExecError: error instanceof WorkflowExecutionError,
        name: error?.name ?? null,
        message: error instanceof Error ? error.message : String(error),
    };
}
console.log(JSON.stringify({ entered, caught, resultSource: result?.resultSource ?? null }));
`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(child.status, 0, `child failed (status=${child.status}): ${child.stderr}`);
    const line = child.stdout.trim().split(/\r?\n/).at(-1);
    return JSON.parse(line);
}

test("workflowScriptRuntimeRefusal refuses Node 26+ when --allow-net is absent and names the cause", () => {
    assert.equal(typeof runner.workflowScriptRuntimeRefusal, "function");
    for (const v24 of ["24.22.1", "24.22.9", "24.30.2", "v24.22.1"]) {
        assert.equal(runner.workflowScriptRuntimeRefusal("step", v24, new Set()), null, v24);
        assert.equal(runner.workflowScriptRuntimeRefusal("step", v24, new Set(["--allow-net"])), null, v24);
    }
    for (const v26Plus of ["26.12.1", "26.13.0", "27.0.0", "v27.0.0", "30.1.2"]) {
        assert.equal(runner.workflowScriptRuntimeRefusal("step", v26Plus, new Set(["--allow-net"])), null, v26Plus);
        const refusal = runner.workflowScriptRuntimeRefusal("fetch_status", v26Plus, new Set());
        assert.equal(typeof refusal, "string", v26Plus);
        assert.match(refusal, /fetch_status/, v26Plus);
        assert.ok(refusal.includes(v26Plus), `${v26Plus}: ${refusal}`);
        assert.match(refusal, /--allow-net/, v26Plus);
        assert.match(refusal, /--permission/, v26Plus);
        assert.match(refusal, /broker/i, v26Plus);
    }
    assert.equal(typeof runner.workflowScriptRuntimeRefusal("fetch_status", "27.0.0", undefined), "string");
    assert.equal(
        runner.workflowScriptRuntimeRefusal("step", process.versions.node, process.allowedNodeEnvironmentFlags),
        null,
        "this test worker can run workflow scripts",
    );
});

test("workflowScriptRuntimeRefusal reports engines-range refusal before checking --allow-net", () => {
    assert.equal(typeof runner.workflowScriptRuntimeRefusal, "function");
    for (const unsupported of ["24.22.0", "25.0.0", "26.0.0", "26.12.0", "", "not-a-version", undefined]) {
        for (const flags of [new Set(), new Set(["--allow-net"])]) {
            const refusal = runner.workflowScriptRuntimeRefusal("step", unsupported, flags);
            assert.equal(typeof refusal, "string", String(unsupported));
            assert.ok(refusal.includes(runner.WORKFLOW_NODE_ENGINES), `${String(unsupported)}: ${refusal}`);
            assert.doesNotMatch(refusal, /--allow-net/, `${String(unsupported)}: ${refusal}`);
        }
    }
});

test("runScriptNode throws WorkflowExecutionError before enter when Node 26+ lacks --allow-net", () => {
    for (const version of ["26.13.0", "27.0.0", "30.1.2"]) {
        const out = runSimulatedNode(version, []);
        assert.equal(out.entered, 0, `${version}: enter must not be called when runtime is refused`);
        assert.ok(out.caught, `${version}: expected WorkflowExecutionError, got resultSource=${out.resultSource}`);
        assert.equal(out.caught.isExecError, true, `${version}: ${JSON.stringify(out.caught)}`);
        assert.equal(out.caught.name, "WorkflowExecutionError");
        assert.match(out.caught.message, /fetch_status/);
        assert.ok(out.caught.message.includes(version), out.caught.message);
        assert.match(out.caught.message, /--allow-net/);
        assert.match(out.caught.message, /--permission/);
        assert.match(out.caught.message, /broker/i);
    }
});

test("workflowErrorWords keeps the missing --allow-net cause within the summary limit for execution_failed", () => {
    const out = runSimulatedNode("27.0.0", []);
    assert.ok(out.caught?.message, "expected WorkflowExecutionError message");
    const words = workflowErrorWords({ code: "execution_failed", message: out.caught.message });
    assert.equal(typeof words, "string");
    assert.ok(words.length <= WORKFLOW_ERROR_WORDS_MAX, `length=${words.length}`);
    assert.match(words, /fetch_status/);
    assert.match(words, /27\.0\.0/);
    assert.match(words, /--allow-net/);
});
