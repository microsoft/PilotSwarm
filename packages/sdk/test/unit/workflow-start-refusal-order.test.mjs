/**
 * Issue #349 unit regression tests: non-workspace refusals on PilotSwarmManagementClient.startSessionWorkflowDefinition
 * (step session 403 WORKFLOW_HUMAN_INPUT_DENIED, nesting level 409 WORKFLOW_NESTING_LIMIT) must run before any
 * workspace/default-folders read or refusal.
 *
 * Run: node --test packages/sdk/test/unit/workflow-start-refusal-order.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";

const OWNER = { provider: "test", subject: "alice" };
const WAIT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: waiter, version: "1.0.0" }
initial: hold
states:
  hold: { type: wait, seconds: 30, transition: { next: { elapsed: done } } }
  done: { type: terminal, outcome: succeeded }
`;

function mockMgmt({ store, sessionId }) {
    const workspaceReads = [];
    const catalog = {
        getSession: async (id) => (id === sessionId ? { sessionId: id, sessionKind: "agent", deletedAt: null, owner: OWNER } : null),
        workflowStore: () => store,
        getSessionCreationConfig: async (id) => {
            if (id === sessionId) workspaceReads.push(["getSessionCreationConfig", id]);
            return null;
        },
        getSessionEventsBefore: async (id, _before, _limit, types) => {
            workspaceReads.push(["getSessionEventsBefore", id, types]);
            return [];
        },
    };
    const mgmt = Object.assign(Object.create(PilotSwarmManagementClient.prototype), {
        config: { workflowCommands: {} },
        _ensureStarted() {},
        _toolsSandboxService: { assertSessionNotDetached: async () => {} },
        _catalog: catalog,
        _artifactStore: null,
        _duroxideClient: null,
        getSessionWorkspace: async (id) => {
            workspaceReads.push(["getSessionWorkspace", id]);
            return { workspace: null, revision: 0 };
        },
    });
    return { mgmt, workspaceReads };
}

test("issue #349: agent step session with no default-folders record is refused 403 WORKFLOW_HUMAN_INPUT_DENIED without workspace reads", async () => {
    const store = {
        sessionDefinitions: new Proxy({}, {
            get: (_target, name) => async () => { throw new Error(`store.sessionDefinitions.${String(name)} was used`); },
        }),
        readWorkflowLineage: async (sessionId) => ({
            sessionId,
            level: 1,
            hasWorkflow: true,
            agentRoot: {
                childSessionId: sessionId,
                nodeExecutionId: "nx-step-1",
                workflowSessionId: "wf-parent-1",
                controllingSessionId: "owner-1",
                distance: 0,
            },
            deleted: false,
        }),
    };
    const { mgmt, workspaceReads } = mockMgmt({ store, sessionId: "step-1" });
    const caught = await mgmt.startSessionWorkflowDefinition(
        "step-1",
        { definitionId: "def-any", operationId: "op-step-no-defaults" },
        { principal: OWNER },
    ).then(() => null, (error) => error);

    assert.equal(caught?.code, "WORKFLOW_HUMAN_INPUT_DENIED", caught?.message);
    assert.equal(caught?.status, 403);
    assert.match(String(caught?.message), /Session step-1 runs a step of workflow wf-parent-1/);
    assert.deepEqual(workspaceReads, []);
});

test("issue #349: level-3 session with no default-folders record is refused 409 WORKFLOW_NESTING_LIMIT without workspace reads", async () => {
    const compiled = compileWorkflow(WAIT_YAML);
    assert.equal(compiled.valid, true);
    const store = {
        readDefinition: async () => null,
        readWorkflowLineage: async (sessionId) => ({
            sessionId,
            level: 3,
            hasWorkflow: false,
            agentRoot: null,
            deleted: false,
        }),
        sessionDefinitions: {
            readDefinition: async (id) => (id === "def-deep"
                ? { definitionId: "def-deep", ownerSessionId: "deep-3", name: "waiter", currentRevision: 1, deletedAt: null }
                : null),
            readRevision: async () => ({ definitionId: "def-deep", revision: 1, valid: true, irSha256: compiled.irSha256, yaml: WAIT_YAML }),
            newestValidRevision: async () => 1,
            listWorkflows: async () => [],
            startBudget: async () => ({ running: 0 }),
        },
    };
    const { mgmt, workspaceReads } = mockMgmt({ store, sessionId: "deep-3" });
    const caught = await mgmt.startSessionWorkflowDefinition(
        "deep-3",
        { definitionId: "def-deep", operationId: "op-deep-no-defaults" },
        { principal: OWNER },
    ).then(() => null, (error) => error);

    assert.equal(caught?.code, "WORKFLOW_NESTING_LIMIT", caught?.message);
    assert.equal(caught?.status, 409);
    assert.match(String(caught?.message), /^This session is at level 3, and the Workflow it starts would be at level 3\./);
    assert.deepEqual(workspaceReads, []);
});
