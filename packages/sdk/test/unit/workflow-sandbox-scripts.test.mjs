/**
 * What the Start check for scripts asks about a sandbox, and what a host that cannot know answers. The Start paths are in
 * test/local/workflow-sandbox-scripts.test.js.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ToolsSandboxError } from "../../dist/tools-sandbox.js";
import { createWorkflowSandboxScripts, requireWorkflowSandboxScripts } from "../../dist/workflow/sandbox-scripts.js";

const SCRIPTS = { nodes: { a: { type: "script" }, end: { type: "terminal" } } };
const catalog = (binding, sandbox = null) => ({ requireSessionSandboxBinding: async () => binding, getToolsSandbox: async () => sandbox });

test("a host that cannot know refuses nothing, and a failed read of the database is not an answer", async () => {
    const unknown = () => null;
    const sandbox = { sandboxId: "s", providerId: "p", profileId: "p", profileRevision: "r1", allocationId: null };
    assert.equal(await createWorkflowSandboxScripts({ catalog: {}, provider: unknown })("x", "child"), null);
    assert.equal(await createWorkflowSandboxScripts({ catalog: catalog({ kind: "null", sandboxId: null }), provider: unknown })("x", "child"), true);
    assert.equal(await createWorkflowSandboxScripts({ catalog: catalog({ kind: "shared", sandboxId: "s" }, sandbox), provider: unknown })("x", "child"), null);
    const failing = error => createWorkflowSandboxScripts({ catalog: { ...catalog(null), requireSessionSandboxBinding: async () => { throw error; } }, provider: unknown })("x", "own");
    assert.equal(await failing(new ToolsSandboxError({ code: "SANDBOX_BINDING_MISSING", retryable: false, message: "none" })), null);
    await assert.rejects(() => failing(new Error("connection lost")), /connection lost/);

    await requireWorkflowSandboxScripts({}, SCRIPTS, { id: "x", workflow: "child" });
    await requireWorkflowSandboxScripts({ sandboxScripts: async () => null }, SCRIPTS, { id: "x", workflow: "child" });
    await requireWorkflowSandboxScripts({ sandboxScripts: async () => false }, SCRIPTS, { id: null, workflow: "child" });
    await assert.rejects(() => requireWorkflowSandboxScripts({ sandboxScripts: async () => false }, SCRIPTS, { id: "x", workflow: "child" }),
        { code: "WORKFLOW_SCRIPTS_NOT_IN_SANDBOX" });
});
