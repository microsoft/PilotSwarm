import test from "node:test";
import assert from "node:assert/strict";
import { workflowRunCommandArgs, workflowRunCommandWire, workflowRunCommandConfirm, workflowRunControls } from "../src/workflow-commands.js";
import { isWorkflowUpdateSender } from "../src/history.js";

test("a tool pause requires an explicit retry with the observed pause ID and repeat warning", () => {
    const model = { run: { status: "paused", runId: "job", toolPause: { pauseId: "visit" } },
        personCommands: { operations: ["resume", "cancel", "readmit"] } };
    assert.deepEqual(workflowRunControls(model).controls.map(item => item.operation), ["cancel"]);
    assert.equal(workflowRunCommandArgs("readmit", {}).ok, false);
    const { args } = workflowRunCommandArgs("readmit", { pauseId: "visit", reason: "Same destination" });
    assert.deepEqual(workflowRunCommandWire("readmit", "job", "retry", args),
        { operation: "readmit", run_id: "job", operation_id: "retry", pause_id: "visit", reason: "Same destination" });
    assert.match(workflowRunCommandConfirm("readmit", "job", args).message, /side effects can repeat/);
    const sender = { kind: "system", display: "workflow tools changed" };
    assert.equal(isWorkflowUpdateSender(sender, "tools_changed"), true);
    assert.equal(isWorkflowUpdateSender(sender, "approval"), false);
    assert.equal(isWorkflowUpdateSender({ ...sender, kind: "user" }, "tools_changed"), false);
});
