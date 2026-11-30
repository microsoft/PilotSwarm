import test from "node:test";
import assert from "node:assert/strict";
import {
    WORKFLOW_INPUT_DENIED_TEXT,
    normalizeWorkflowInputPolicy,
    selectWorkflowInputCheck,
    selectWorkflowInputNote,
    workflowDraftBuffer,
    workflowGraphOrder,
    workflowInputNoteText,
    workflowInputPolicyApplies,
    workflowPublicationChange,
    workflowPublicationConfirm,
    workflowPublicationPin,
    workflowTestChange,
    workflowTestConfirm,
    workflowTestPin,
    workflowViewDraftRefusal,
    workflowViewTestRefusal,
} from "../src/workflow-projection.js";
import { WORKFLOW_TEST_NOTICE_TEXT, WORKFLOW_TEST_REAL_AGENT_NOTICE_TEXT, WORKFLOW_TEST_NEEDS_DRAFT_TEXT } from "../src/workflow-commands.js";

test("workflowPublicationConfirm preserves safety notices for publish, publish_and_start, and start", () => {
    const pin = workflowPublicationPin({ state: "draft", revision: 3, definitionHash: "h3" });
    assert.deepEqual(pin, { state: "draft", revision: 3, definitionHash: "h3" });

    const pub = workflowPublicationConfirm("publish", pin, { name: "deploy", semver: "1.0.0" }, {});
    assert.match(pub.title, /Publish Revision 3/);
    assert.match(pub.message, /Publication approves no repository write and grants no tool\./);
    assert.match(pub.message, /does not start/);

    const pubStart = workflowPublicationConfirm("publish_and_start", pin, { name: "deploy", semver: "1.0.0" }, { inputs: { env: "staging" } });
    assert.match(pubStart.title, /Start Revision 3/);
    assert.match(pubStart.message, /This revision no longer changes after it starts, and its effects are real\./);
    assert.match(pubStart.message, /"env":"staging"/);

    const publishedPin = workflowPublicationPin({ state: "published", publishedRevision: 4, publishedDefinitionHash: "h4" });
    const startOnly = workflowPublicationConfirm("start", publishedPin, { name: "deploy" }, { inputs: {}, vars: { retries: 2 } });
    assert.match(startOnly.message, /Its effects are real\./);
    assert.match(startOnly.message, /"retries":2/);
});

test("workflowPublicationChange detects draft advancement, concurrent publication, and removal", () => {
    const pin = { state: "draft", revision: 2, definitionHash: "h2" };
    assert.equal(workflowPublicationChange(pin, { state: "draft", revision: 2, definitionHash: "h2" }), null);
    assert.match(workflowPublicationChange(pin, { state: "draft", revision: 3, definitionHash: "h3" }), /now shows revision 3/);
    assert.match(workflowPublicationChange(pin, { state: "published", publishedRevision: 2, publishedDefinitionHash: "h2" }), /made revision 2 final meanwhile/);
    assert.match(workflowPublicationChange(pin, null), /can no longer be started here/);
});

test("workflowTestPin, workflowTestChange, workflowTestConfirm, and workflowViewTestRefusal preserve safety and draft rules", () => {
    const pin = workflowTestPin({ state: "draft", revision: 5, definitionHash: "h5" });
    assert.deepEqual(pin, { state: "draft", revision: 5, definitionHash: "h5" });
    assert.equal(workflowTestChange(pin, { state: "published", revision: 5, definitionHash: "h5" }), null);
    assert.match(workflowTestChange(pin, { state: "draft", revision: 6, definitionHash: "h6" }), /now shows revision 6/);
    assert.match(workflowTestChange(pin, null), /can no longer be tested here/);

    const mocked = workflowTestConfirm(pin, { name: "triage", semver: "0.1.0" }, { agentMode: "mocked", inputs: { id: 1 }, scenario: "happy" });
    assert.equal(mocked.title, "Start Test Run");
    assert.ok(mocked.message.includes(WORKFLOW_TEST_NOTICE_TEXT));
    assert.ok(!mocked.message.includes(WORKFLOW_TEST_REAL_AGENT_NOTICE_TEXT));
    assert.match(mocked.message, /scenario 'happy'/);

    const real = workflowTestConfirm(pin, { name: "triage" }, { agentMode: "real", inputs: {} });
    assert.ok(real.message.includes(WORKFLOW_TEST_NOTICE_TEXT));
    assert.ok(real.message.includes(WORKFLOW_TEST_REAL_AGENT_NOTICE_TEXT));
    assert.match(real.message, /real agents, which spend model tokens/);

    assert.equal(workflowViewTestRefusal({ projection: { testControls: { revision: 1 } } }), null);
    assert.equal(
        workflowViewTestRefusal({ projection: { definitionModel: { definition: { state: "published" }, personCommands: { operations: [] } } } }),
        `Test not started: ${WORKFLOW_TEST_NEEDS_DRAFT_TEXT}`,
    );
});

test("workflowDraftBuffer tracks unsaved edits and adopts newer revisions when clean", () => {
    assert.equal(workflowDraftBuffer(null, null), null);
    const editor = { revision: 2, yaml: "name: flow\n" };
    assert.deepEqual(workflowDraftBuffer(null, editor), { base: { revision: 2, yaml: "name: flow\n" }, text: "name: flow\n", cursor: 0 });

    // Clean edit from an older revision advances to the new revision
    const cleanOld = { base: { revision: 1, yaml: "name: old\n" }, text: "name: old\n", cursor: 4 };
    assert.deepEqual(workflowDraftBuffer(cleanOld, editor), { base: { revision: 2, yaml: "name: flow\n" }, text: "name: flow\n", cursor: 4 });

    // Dirty edit from an older revision is preserved instead of overwritten
    const dirtyOld = { base: { revision: 1, yaml: "name: old\n" }, text: "name: edited\n", cursor: 12 };
    assert.deepEqual(workflowDraftBuffer(dirtyOld, editor), dirtyOld);

    assert.match(
        workflowViewDraftRefusal({ projection: { definitionModel: { definition: { state: "published" }, personCommands: { operations: [] } } } }),
        /Draft not saved: The definition no longer changes/,
    );
});

test("normalizeWorkflowInputPolicy, workflowInputPolicyApplies, selectWorkflowInputCheck, and selectWorkflowInputNote", () => {
    assert.equal(normalizeWorkflowInputPolicy(null), null);
    const denied = normalizeWorkflowInputPolicy({
        canSendPrompt: false,
        canAnswer: false,
        canSteer: false,
        workflowInput: { reason: "Managed by workflow.", workflowSessionId: "wf-1", controllingSessionId: "owner-1" },
    });
    assert.deepEqual(denied, {
        canSendPrompt: false,
        canAnswer: false,
        canSteer: false,
        reason: "Managed by workflow.",
        workflowSessionId: "wf-1",
        controllingSessionId: "owner-1",
    });

    const sessionsById = {
        "owner-1": { sessionId: "owner-1", title: "Release Planner", parentSessionId: null, sessionKind: "agent" },
        "wf-1": { sessionId: "wf-1", title: "Workflow: deploy", parentSessionId: "owner-1", sessionKind: "workflow" },
        "child-1": { sessionId: "child-1", title: "Step agent", parentSessionId: "wf-1", sessionKind: "agent" },
        "plain-child": { sessionId: "plain-child", title: "Helper", parentSessionId: "owner-1", sessionKind: "agent" },
        "orphan": { sessionId: "orphan", title: "Orphan", parentSessionId: "unloaded-parent", sessionKind: "agent" },
    };
    const state = {
        sessions: { byId: sessionsById },
        ui: {
            workflowInputPolicies: { "child-1": denied },
            workflowInputChecks: { "orphan": "checking", "child-1": "checking" },
        },
    };

    assert.equal(workflowInputPolicyApplies(state, "owner-1"), false);
    assert.equal(workflowInputPolicyApplies(state, "wf-1"), false);
    assert.equal(workflowInputPolicyApplies(state, "plain-child"), false);
    assert.equal(workflowInputPolicyApplies(state, "child-1"), true);
    assert.equal(workflowInputPolicyApplies(state, "orphan"), true);

    assert.equal(selectWorkflowInputCheck(state, "child-1"), null, "recorded policy clears checking phase");
    assert.equal(selectWorkflowInputCheck(state, "orphan"), "checking");

    assert.equal(selectWorkflowInputNote(state, "child-1"), "Managed by workflow. To change this, message Release Planner.");
    assert.equal(workflowInputNoteText(null, null, null), WORKFLOW_INPUT_DENIED_TEXT);
    assert.equal(workflowInputNoteText(null, null, "Planner"), "Read-only. To change this, message Planner.");
});

test("workflowGraphOrder orders states by graph layer and returns empty list without definition", () => {
    assert.deepEqual(workflowGraphOrder(null), []);
    const order = workflowGraphOrder({
        initial: "start",
        states: [
            { id: "done", type: "terminal", outcome: "succeeded" },
            { id: "work", type: "script", next: { ok: "done" } },
            { id: "start", type: "script", next: { ok: "work" } },
        ],
    });
    assert.deepEqual(order.map((item) => item.id), ["start", "work", "done"]);
});
