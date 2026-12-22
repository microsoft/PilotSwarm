import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { workflowDefinitionFromTool } from "../../src/workflow/definition-tool.ts";
import { workflowToolGrant } from "../../src/workflow/tool-policy.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "workflow-tool-requirements" };
const ACTOR = { kind: "system", name: "workflow-tool-requirements-test" };
const yaml = source => `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: poller, version: "1.0.0" }
initial: poll
states:
  poll:
    type: script
    source: |
      ${source}
      await setResult("success", {});
    transition: { next: { success: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;

describe("Workflow start tool preflight (FB-009 and FB-014)", () => {
    it("refuses a literal control tool inside try/catch before creating or dispatching a Workflow", { timeout: 120_000 }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const dispatched = [];
            const host = { catalog: h.catalog, store: h.store, duroxideClient: {
                startOrchestrationVersioned: async id => { dispatched.push(id); },
                getStatus: async () => ({ status: "Running" }), enqueueEvent: async () => {},
            } };
            const session = randomUUID();
            await h.catalog.createSession(session, { owner: OWNER, ...rootBinding() });
            const binding = { policy: "node-parent-tools-v1", parentSessionId: session, owner: OWNER, config: {},
                capabilities: { revision: 0, selections: [] }, tools: [workflowToolGrant({ name: "wait", input_schema: {} })],
                sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "fixture" };
            const context = { callerSessionId: session, host, owner: OWNER, toolCallId: randomUUID(), binding: async () => binding };
            const saved = JSON.parse(await workflowDefinitionFromTool({ operation: "save", name: "poller",
                yaml: yaml('try { await callTool("wait", { seconds: 1 }); } catch {}') }, context));
            expect(saved).toMatchObject({ ok: true, valid: true, errors: [], warnings: [{
                code: "WORKFLOW_TOOL_NOT_GRANTED", message: "Workflow control tool 'wait' cannot run in a script.",
            }] });
            const refused = JSON.parse(await workflowDefinitionFromTool({ operation: "start", name: "poller" },
                { ...context, toolCallId: randomUUID() }));
            expect(refused).toMatchObject({ ok: false, error: {
                code: "WORKFLOW_TOOLS_UNAVAILABLE", message: expect.stringContaining("Workflow control tool 'wait' cannot run in a script."),
            } });
            expect(await h.store.sessionDefinitions.listWorkflows({ definitionId: saved.definitionId })).toEqual([]);
            expect((await h.catalog.listSessions()).filter(row => row.parentSessionId === session && row.sessionKind === "workflow")).toEqual([]);
            expect(dispatched).toEqual([]);
        } finally { await h.stop(); }
    });

    it("FB-016/017: Save/read show script errors and concurrency warnings before Start", { timeout: 120_000 }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const host = { catalog: h.catalog, store: h.store, duroxideClient: {
                startOrchestrationVersioned: async () => {}, getStatus: async () => ({ status: "Running" }), enqueueEvent: async () => {},
            } };
            const session = randomUUID();
            await h.catalog.createSession(session, { owner: OWNER, ...rootBinding() });
            const context = { callerSessionId: session, host, owner: OWNER, toolCallId: randomUUID(), binding: async () => null };
            const invalid = JSON.parse(await workflowDefinitionFromTool({ operation: "save", name: "poller", yaml: yaml("return;") }, context));
            expect(invalid).toMatchObject({ ok: true, valid: false, errors: [{ code: "WORKFLOW_SCRIPT_SYNTAX", path: "states.poll.source" }] });
            expect(invalid.errors[0].message).toContain("(1:0)");
            const shown = JSON.parse(await workflowDefinitionFromTool({ operation: "read", name: "poller" }, context));
            expect(shown.shown.errors).toEqual(invalid.errors);
            const refused = JSON.parse(await workflowDefinitionFromTool({ operation: "start", name: "poller", revision: 1 }, context));
            expect(refused).toMatchObject({ ok: false, error: { code: "DEFINITION_INVALID" } });
            expect(await h.store.sessionDefinitions.listWorkflows({ definitionId: invalid.definitionId })).toHaveLength(0);
            const warning = JSON.parse(await workflowDefinitionFromTool({ operation: "save", name: "poller", definition_id: invalid.definitionId,
                expected_revision: 1, yaml: yaml('await Promise.all([callTool("read_facts", {}), callTool("read_facts", {})]);') },
            { ...context, toolCallId: randomUUID() }));
            expect(warning).toMatchObject({ ok: true, valid: true });
            expect(warning.warnings.some(item => item.code === "WORKFLOW_TOOLS_CONCURRENT" && item.message.includes("Await each callTool"))).toBe(true);
            const readWarning = JSON.parse(await workflowDefinitionFromTool({ operation: "read", name: "poller" }, context));
            expect(readWarning.shown.warnings).toEqual(warning.warnings);
        } finally { await h.stop(); }
    });

    it("warns at Save/read, refuses before a claim, and starts once the literal tool is granted", { timeout: 120_000 }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const dispatched = [];
            const host = { catalog: h.catalog, store: h.store, duroxideClient: {
                startOrchestrationVersioned: async id => { dispatched.push(id); },
                getStatus: async () => ({ status: "Running" }), enqueueEvent: async () => {},
            } };
            const session = randomUUID();
            await h.catalog.createSession(session, { owner: OWNER, ...rootBinding() });
            const binding = { policy: "node-parent-tools-v1", parentSessionId: session, owner: OWNER, config: {},
                capabilities: { revision: 0, selections: [] }, tools: [], sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "fixture" };
            const context = { callerSessionId: session, host, owner: OWNER, toolCallId: randomUUID(), binding: async () => binding };
            const save = JSON.parse(await workflowDefinitionFromTool({ operation: "save", name: "poller",
                yaml: yaml('await callTool("read_facts", {});') }, context));
            expect(save).toMatchObject({ ok: true, valid: true, errors: [], warnings: [{ code: "WORKFLOW_TOOL_NOT_GRANTED" }] });
            expect(save.warnings[0].message).toContain("read_facts");
            const read = JSON.parse(await workflowDefinitionFromTool({ operation: "read", name: "poller" }, context));
            expect(read.shown.warnings).toEqual(save.warnings);
            const start = async () => JSON.parse(await workflowDefinitionFromTool({ operation: "start", name: "poller" },
                { ...context, toolCallId: "start-once" }));
            const refused = await start();
            expect(refused).toMatchObject({ ok: false, error: { code: "WORKFLOW_TOOLS_UNAVAILABLE" } });
            expect(refused.error.message).toContain("read_facts");
            expect(await h.store.sessionDefinitions.listWorkflows({ definitionId: save.definitionId })).toEqual([]);
            expect(dispatched).toEqual([]);
            const children = (await h.catalog.listSessions()).filter(row => row.parentSessionId === session && row.sessionKind === "workflow");
            expect(children).toEqual([]);
            binding.tools.push(workflowToolGrant({ name: "read_facts", input_schema: { type: "object" } }));
            const admitted = await start();
            expect(admitted).toMatchObject({ ok: true, replayed: false, revision: 1 });
            expect(dispatched).toHaveLength(1);
            const replay = await start();
            expect(replay).toMatchObject({ ok: true, replayed: true, workflowId: admitted.workflowId, runId: admitted.runId });
        } finally { await h.stop(); }
    });

    it("D4: a held canvas tool starts; publish_canvas_app is refused with M4, even for an old grant; dynamic names return a visible warning", { timeout: 120_000 }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const dispatched = [];
            const host = { catalog: h.catalog, store: h.store, duroxideClient: {
                startOrchestrationVersioned: async id => { dispatched.push(id); }, getStatus: async () => ({ status: "Running" }), enqueueEvent: async () => {},
            } };
            const session = randomUUID();
            await h.catalog.createSession(session, { owner: OWNER, ...rootBinding() });
            const binding = { policy: "node-parent-tools-v1", parentSessionId: session, owner: OWNER, config: {},
                capabilities: { revision: 0, selections: [] },
                tools: ["update_canvas", "publish_canvas_app"].map(name => workflowToolGrant({ name, input_schema: {} })),
                sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "fixture" };
            const save = (source, expected = null) => saveSessionWorkflowDefinition(host, { ownerSessionId: session, name: "poller", yaml: yaml(source),
                expected, actor: { kind: "session", sessionId: session }, operationId: randomUUID(), by: "session" });
            const saved = await save('await callTool("update_canvas", { session_id: "parent", data: {} });');
            const started = await startSessionWorkflowDefinition(host, { ownerSessionId: session, definition: { definitionId: saved.receipt.definitionId },
                inputs: {}, actor: ACTOR, operationId: "canvas-start", owner: OWNER, binding });
            expect(started.warnings ?? []).toEqual([]);
            expect(await h.store.sessionDefinitions.listWorkflows({ definitionId: saved.receipt.definitionId })).toHaveLength(1);
            expect(dispatched).toHaveLength(1);
            const publish = await save('await callTool("publish_canvas_app", { session_id: "parent", name: "board" });',
                { definitionId: saved.receipt.definitionId, revision: 1 });
            await expect(startSessionWorkflowDefinition(host, { ownerSessionId: session, definition: { definitionId: publish.receipt.definitionId },
                revision: 2, inputs: {}, actor: ACTOR, operationId: "publish-start", owner: OWNER, binding })).rejects.toMatchObject({
                code: "WORKFLOW_TOOLS_UNAVAILABLE", message: expect.stringContaining("Canvas tool 'publish_canvas_app' cannot run in a Workflow script."),
            });
            expect(await h.store.sessionDefinitions.listWorkflows({ definitionId: saved.receipt.definitionId })).toHaveLength(1);
            expect(dispatched).toHaveLength(1);
            const dynamic = await saveSessionWorkflowDefinition(host, { ownerSessionId: session, name: "poller", yaml: yaml("await callTool(context.inputs.tool, {});"),
                expected: { definitionId: saved.receipt.definitionId, revision: 2 }, actor: { kind: "session", sessionId: session },
                operationId: randomUUID(), by: "session" });
            const dynamicStart = await startSessionWorkflowDefinition(host, { ownerSessionId: session, definition: { definitionId: dynamic.receipt.definitionId },
                inputs: { tool: "read_facts" }, actor: ACTOR, operationId: "dynamic-start", owner: OWNER, binding });
            expect(dynamicStart.warnings).toMatchObject([{ code: "WORKFLOW_TOOLS_DYNAMIC" }]);
        } finally { await h.stop(); }
    });
});
