/**
 * Issue #570 (Option A): unit tests for built-in Workflow tool declarations, handlers,
 * guidance, scheduling hints, package A2 validation lift, compatibility exports, and skill budget.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ManagedSession } from "../../dist/managed-session.js";
import { SessionManager } from "../../dist/session-manager.js";
import { validateAgentPackageDir } from "../../dist/agent-package-format.js";
import { declareTestMcpMethods, publishTestMcpCatalog } from "../helpers/identity-registry.mjs";
import {
    WORKFLOW_DECISION_GUIDANCE,
    WORKFLOW_INSIDE_GUIDANCE,
    WORKFLOW_INSIDE_LIMITS_GUIDANCE,
    WORKFLOW_PERSON_CONTROL_GUIDANCE,
    WORKFLOW_SCHEDULING_HINT,
    WORKFLOW_SKILLS_DIR,
} from "../../dist/workflow/guidance.js";
import {
    WORKFLOW_DEFINITION_TOOLS_REFUSED,
    workflowDefinitionToolsRefused,
} from "../../dist/workflow/input-policy.js";
import {
    agentBringsWorkflowsRefusal,
    requireNoAgentBringsWorkflows,
} from "../../dist/workflow/service.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";

function makeToolHarness({ config = {}, controlToolBridge } = {}) {
    const session = { abort() {} };
    const managed = new ManagedSession("inside-wf-unit-session", session, config);
    const state = {
        session,
        pendingActions: [],
        queuedActions: [],
        subAgents: [],
        waitThreshold: 0,
    };
    const handlers = managed.buildToolHandlers(state, {
        ...(controlToolBridge !== undefined ? { controlToolBridge } : {}),
    });
    return {
        handlers,
        call: (name, args = {}, invocation = { toolCallId: "tc-1" }) => {
            const tool = handlers.find((entry) => entry.name === name);
            if (!tool) throw new Error(`Tool not registered: ${name}`);
            return tool.handler(args, invocation);
        },
    };
}

test("subAgentToolDefs declares workflow_definition, update_workflow, and read_workflow(updateWorkflow: true) inside a Workflow while still omitting spawn_agent workspace", () => {
    const defs = ManagedSession.subAgentToolDefs({
        workflowMilestone: true,
        workflowAgentChild: true,
        workflowInsideWorkflow: true,
        workspaceTools: true,
    });
    const byName = new Map(defs.map((d) => [d.name, d]));
    assert.ok(byName.has("workflow_definition"), "workflow_definition must be declared inside a Workflow");
    assert.ok(byName.has("update_workflow"), "update_workflow must be declared inside a Workflow");
    assert.ok(!byName.has("spawn_workflow"), "legacy spawn_workflow stays undeclared");
    assert.ok(
        byName.get("read_workflow").description.includes("update_workflow recover"),
        "read_workflow inside a Workflow should mention update_workflow recover",
    );
    const spawnProps = Object.keys(byName.get("spawn_agent").parameters.properties);
    assert.equal(spawnProps.includes("workspace"), false, "spawn_agent must still omit workspace inside a Workflow");
});

test("ManagedSession handlers inside a Workflow forward workflow_definition, update_workflow, and legacy spawn_workflow to the bridge, while refusing explicit workspace override", async () => {
    const calls = [];
    const bridge = {
        workflowMilestone: true,
        workflowDefinition: async (args) => {
            calls.push(["workflow_definition", args.operation]);
            return JSON.stringify({ ok: true, operation: args.operation });
        },
        updateWorkflow: async (args) => {
            calls.push(["update_workflow", args.operation]);
            return JSON.stringify({ ok: true, operation: args.operation });
        },
        spawnWorkflow: async (args) => {
            calls.push(["spawn_workflow", Boolean(args.start)]);
            return JSON.stringify({ ok: true });
        },
    };
    const h = makeToolHarness({
        config: { workflowInsideWorkflow: true, workflowAgentChild: true, workspaceTools: true },
        controlToolBridge: bridge,
    });

    const defRes = JSON.parse(await h.call("workflow_definition", { operation: "list" }));
    assert.equal(defRes.ok, true);
    const updRes = JSON.parse(await h.call("update_workflow", { workflow_id: "wf-1", operation: "pause", operation_id: "op-1" }));
    assert.equal(updRes.ok, true);
    const yaml = "apiVersion: pilotswarm.dev/v1\nkind: Workflow\nmetadata: { name: nested, version: \"1.0.0\" }\ninitial: done\nstates:\n  done: { type: terminal, outcome: succeeded }\n";
    const spRes = JSON.parse(await h.call("spawn_workflow", { yaml, state: "published", start: true }));
    assert.equal(spRes.ok, true);
    assert.deepEqual(calls, [
        ["workflow_definition", "list"],
        ["update_workflow", "pause"],
        ["spawn_workflow", true],
    ]);

    // Explicit workspace override on workflow_definition start or spawn_workflow start stays refused inside a Workflow.
    const wsRefused = JSON.parse(await h.call("workflow_definition", { operation: "start", name: "nested", workspace: "none" }));
    assert.equal(wsRefused.ok, false);
    assert.equal(wsRefused.error.code, "WORKFLOW_COMMAND_INVALID");
    assert.match(wsRefused.error.message, /cannot choose a different workspace/i);

    const spWsRefused = JSON.parse(await h.call("spawn_workflow", { yaml, state: "published", start: true, workspace: "none" }));
    assert.equal(spWsRefused.ok, false);
    assert.equal(spWsRefused.error.code, "WORKFLOW_COMMAND_INVALID");
});

test("SessionManager gives inside-Workflow sessions normal Workflow guidance and scheduling hints while preserving set_session_workspace hiding and MCP filters", async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ps-issue570-sm-"));
    const opened = [];
    // Identity manifest: a base MCP server is offered only with its per-method rows, and only a published binding is
    // served (declareTestMcpMethods, publishTestMcpCatalog). The rows for the two methods this test names.
    declareTestMcpMethods({ pilotswarm: { workflow_definition: { runAs: "inherit" }, update_workflow: { runAs: "inherit" } } });
    publishTestMcpCatalog({ pilotswarm: { type: "http", url: "http://127.0.0.1:9/mcp", tools: ["*"] } });
    const manager = new SessionManager(
        undefined,
        null,
        {
            frameworkBasePrompt: "Base prompt.",
            baseMcpServers: { pilotswarm: { type: "http", url: "http://127.0.0.1:9/mcp", tools: ["*"] } },
        },
        home,
    );
    manager.workflowScriptsEnabled = true;
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    manager.ensureClient = async () => ({
        createSession: async (cfg) => {
            opened.push(cfg);
            fs.mkdirSync(path.join(home, cfg.sessionId), { recursive: true });
            return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
        },
        resumeSession: async (_id, cfg) => {
            opened.push(cfg);
            return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
        },
        deleteSession: async () => {},
    });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });

    await manager.getOrCreate(
        "step-1",
        {
            toolNames: [],
            workflowInsideWorkflow: true,
            workflowAgentChild: true,
            workflowMilestoneTurn: true,
            workspaceDefaults: { home: null, extra: [] },
        },
        { turnIndex: 0 },
    );
    const cfg = opened.at(-1);
    const prompt = JSON.stringify(cfg.systemMessage);
    assert.ok(!prompt.includes(WORKFLOW_INSIDE_GUIDANCE), "inside-Workflow session should not carry WORKFLOW_INSIDE_GUIDANCE");
    assert.ok(prompt.includes("Definitions belong to this session"), "inside-Workflow session should carry DEFINITION_GUIDANCE");
    assert.ok(prompt.includes(WORKFLOW_DECISION_GUIDANCE), "inside-Workflow session should carry WORKFLOW_DECISION_GUIDANCE");
    assert.ok(prompt.includes(WORKFLOW_PERSON_CONTROL_GUIDANCE), "inside-Workflow session should carry WORKFLOW_PERSON_CONTROL_GUIDANCE");
    assert.ok(prompt.includes(WORKFLOW_INSIDE_LIMITS_GUIDANCE), "inside-Workflow session should carry WORKFLOW_INSIDE_LIMITS_GUIDANCE");

    const toolNames = cfg.tools.map((tool) => tool.name);
    assert.ok(toolNames.includes("workflow_definition"));
    assert.ok(toolNames.includes("update_workflow"));
    assert.ok(!toolNames.includes("set_session_workspace"), "set_session_workspace must stay hidden inside a Workflow");
    for (const sched of ["cron", "cron_at"]) {
        const tool = cfg.tools.find((entry) => entry.name === sched);
        assert.ok(tool.description.includes(WORKFLOW_SCHEDULING_HINT), `${sched} should carry WORKFLOW_SCHEDULING_HINT`);
    }
    assert.ok(cfg.excludedTools.includes("mcp:pilotswarm-workflow_definition"), "MCP workflow_definition filter must remain active");
    assert.ok(cfg.excludedTools.includes("mcp:pilotswarm-update_workflow"), "MCP update_workflow filter must remain active");
});

test("validateAgentPackageDir allows a packaged workflow whose agent step invokes a packaged agent declaring workflows:", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-issue570-pkg-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    };
    write("plugin.json", JSON.stringify({ name: "release-tools", version: "1.0.0", description: "Release tools." }));
    write("agents/release-watcher.agent.md", "---\nname: release-watcher\ndescription: Watches releases.\nschemaVersion: 1\nversion: 1.0.0\nworkflows: [release-watch]\n---\nYou watch releases.\n");
    write("workflows/release-watch/workflow.yaml", "apiVersion: pilotswarm.dev/v1\nkind: Workflow\nmetadata: { name: release-watch, version: \"1.0.0\" }\ninitial: hold\nstates:\n  hold: { type: wait, seconds: 30, transition: { next: { elapsed: done } } }\n  done: { type: terminal, outcome: succeeded }\n");
    write("workflows/release-watch/card.md", "---\nname: release-watch\ndescription: Watches a release.\nwhenToUse: When watching.\noutcomes:\n  done: Done.\neffects: None.\n---\n");
    write("workflows/delegate/workflow.yaml", "apiVersion: pilotswarm.dev/v1\nkind: Workflow\nmetadata: { name: delegate, version: \"1.0.0\" }\ninitial: ask\nstates:\n  ask:\n    type: agent\n    invoke: { agent: { name: release-watcher } }\n    timeoutSeconds: 600\n    transition: { next: { checked: done, failure: failed } }\n  done: { type: terminal, outcome: succeeded }\n  failed: { type: terminal, outcome: failed }\n");
    write("workflows/delegate/card.md", "---\nname: delegate\ndescription: Delegates to watcher.\nwhenToUse: When delegating.\noutcomes:\n  done: Done.\n  failed: Failed.\neffects: One agent step.\n---\n");

    const validation = await validateAgentPackageDir(dir, { skipSyntaxCheck: true });
    assert.deepEqual(validation.errors, [], JSON.stringify(validation.errors));
});

test("compatibility exports stay exported, requireNoAgentBringsWorkflows resolves cleanly, and workflow-limits skill fits budget", async () => {
    assert.equal(WORKFLOW_DEFINITION_TOOLS_REFUSED, "WORKFLOW_DEFINITION_TOOLS_REFUSED");
    assert.equal(typeof workflowDefinitionToolsRefused, "function");
    assert.equal(typeof agentBringsWorkflowsRefusal, "function");
    assert.equal(agentBringsWorkflowsRefusal("ask", "watcher", "Nothing.").code, "AGENT_HAS_WORKFLOWS");

    const compiled = compileWorkflow(`
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: delegate, version: "1.0.0" }
initial: ask
states:
  ask:
    type: agent
    invoke: { agent: { name: watcher, package: pkg } }
    timeoutSeconds: 600
    transition: { next: { ok: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`);
    assert.equal(compiled.valid, true);
    await requireNoAgentBringsWorkflows(
        { resolveAgent: async () => ({ name: "watcher", packageName: "pkg", packageVersion: "1.0.0", packageId: "p1", bringsWorkflows: true }) },
        compiled.ir,
        "owner-1",
        "Nothing was saved.",
    );

    const skillBytes = fs.statSync(path.join(WORKFLOW_SKILLS_DIR, "workflow-limits", "SKILL.md")).size;
    assert.ok(skillBytes <= 20 * 1024, `workflow-limits/SKILL.md is ${skillBytes} bytes (max 20,480)`);
});
