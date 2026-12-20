/**
 * Workflow Simplified stage 2.1, without a database: the workflow_definition tool's declaration and its refusals of an
 * invalid call before anything is read; a person's codes map to HTTP statuses; the session definition tables' shape (the
 * live name key, the owner-session-ended trigger); the declarations (with Workflows on, inside a Workflow, off). The store's rules
 * run on PostgreSQL in test/local/workflow-session-definitions.test.js and the save note in
 * test/local/workflow-session-notes-turn.test.js.
 *
 * Run: node --test test/unit/workflow-session-definitions.test.mjs
 */
import test from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import { ManagedSession } from "../../dist/managed-session.js";
import { WORKFLOW_DEFINITION_TOOL, WORKFLOW_DEFINITION_TOOL_SPEC, workflowDefinitionFromTool, workflowDefinitionToolSpec } from "../../dist/workflow/definition-tool.js";
import {
    sessionActorWords, sessionSaveRequestSha256, OWNER_SESSION_ENDED_STATES,
    spawnTargetsOfIr, matchingSpawnStatesOfIr,
} from "../../dist/workflow/session-definition-store.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { workflowCommandStatus } from "../../dist/workflow/human-commands.js";
import { workflowMigration } from "../../dist/migrations/workflow-0088.js";
import { workflowSessionNamesMigration } from "../../dist/migrations/workflow-session-names-0089.js";
import { WORKFLOW_DEFINITION_TOOLS } from "../../dist/workflow/input-policy.js";

/** A host whose store must not be read: every refusal here comes before it. */
const untouched = () => ({ store: new Proxy({}, { get: (_target, name) => { throw new Error(`the store was used (${String(name)})`); } }) });
const call = (args, extra = {}) => workflowDefinitionFromTool(args, { callerSessionId: "chat", host: untouched(), toolCallId: "call-1", owner: null,
    binding: async () => null, ...extra }).then(text => JSON.parse(text));

test("the tool: one name, list, read, save, start, test, card and delete, the guard's arguments; its words say a change is a revision", () => {
    assert.equal(WORKFLOW_DEFINITION_TOOL, "workflow_definition");
    // Stage 2.3: card (a package definition's interface card) and update (start a package's newer version).
    // Owner 2026-11-26 (Q8 reversed): delete removes one of the session's own definitions.
    assert.deepEqual(WORKFLOW_DEFINITION_TOOL_SPEC.parameters.properties.operation.enum, ["list", "read", "save", "start", "test", "card", "delete"]);
    for (const key of ["name", "definition_id", "operation_id", "expected_revision", "yaml", "revision", "inputs", "vars", "workspace", "notify_on_completion", "fixtures", "test_id", "update"]) {
        assert.ok(WORKFLOW_DEFINITION_TOOL_SPEC.parameters.properties[key], key);
    }
    // Owner 2026-11-08T16:55Z: the declaration carries its contract; the workflow-tools skill has the details.
    const text = WORKFLOW_DEFINITION_TOOL_SPEC.description;
    assert.ok(text.length <= 900, `${text.length}`);
    for (const phrase of ["This session's Workflow Definitions, each named, with revisions 1, 2, 3.", "a stale save is refused",
        "a revision with errors is saved but cannot start", "start again to run it again",
        "delete: remove one of your own definitions",
        "test: only when the user asks, or before you publish it in a package.",
        // Stage 2.3 (P3, P4, D7, E2-7).
        "under canStart the package definitions (<package>/<name>, locked) you may start", "read it before you start one",
        "Call load_skill with name workflow-tools for every argument."]) {
        assert.ok(text.includes(phrase), phrase);
    }
    const skill = fs.readFileSync(new URL("../../plugins/workflow/skills/workflow-tools/SKILL.md", import.meta.url), "utf8");
    const testing = skill.match(/^### Test a revision\r?\n([\s\S]*?)(?=^## )/m)?.[1];
    assert.ok(testing, "workflow-tools: testing section");
    const prose = testing.replace(/\s+/g, " ").trim();
    assert.match(prose, /^Test only on request(?: \(e\.g\. "test it before you start it"\))? or before package publication\. `start` needs no test\./,
        "workflow-tools: test only on request or before package publication, never required for start");
    assert.match(prose, /\ban unanswered call fails the test and is named\./, "workflow-tools: fail and name an unanswered call");
    const tools = skill.replace(/\s+/g, " ");
    for (const phrase of ["every save is a new revision, and a Workflow runs the revision it started with", "A save based on an older revision is refused",
        "Read again and redo your change on the newest revision.",
        "A package's definition is named `<package>/<name>`", "you start it, you never save it", "`list` shows the ones you may start under `canStart`.",
        "Read its `card` first", "ask the person for any input you lack",
        "| `delete` |", "DEFINITION_IN_USE"]) {
        assert.ok(tools.includes(phrase), `workflow-tools: ${phrase}`);
    }
});

test("an invalid call is refused before anything is read, with its code", async () => {
    for (const [args, extra, code] of [
        [{ operation: "explode" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "read" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "save", yaml: "x" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "save", name: "n", yaml: "x" }, { toolCallId: null }, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "save", name: "n", yaml: "x", definition_id: "d" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "save", name: "n", yaml: "x", expected_revision: 2 }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "save", name: "n", yaml: "x", definition_id: "d", expected_revision: 0 }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "start" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "start", name: "n", inputs: [1] }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "read", name: "n", revision: "2" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "delete" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "delete", name: "n" }, { toolCallId: null }, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "delete", name: "n", operation_id: "" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "delete", name: "n", operation_id: "   " }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "delete", name: "n", operation_id: 123 }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "delete", name: "n", operation_id: "bad\u0000id" }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "delete", definition_id: "   " }, {}, "WORKFLOW_COMMAND_INVALID"],
        [{ operation: "delete", name: "   " }, {}, "WORKFLOW_COMMAND_INVALID"],
    ]) {
        const answer = await call(args, extra);
        assert.equal(answer.ok, false, JSON.stringify(args));
        assert.equal(answer.error.code, code, `${JSON.stringify(args)}: ${answer.error.message}`);
    }
});

test("a person's refusals map to HTTP statuses: not found, invalid, unprocessable, a limit, and conflicts", () => {
    for (const code of ["DEFINITION_NOT_FOUND", "REVISION_NOT_FOUND", "SESSION_NOT_FOUND"]) assert.equal(workflowCommandStatus(code), 404, code);
    assert.equal(workflowCommandStatus("WORKFLOW_NAME_MISMATCH"), 400);
    for (const code of ["DEFINITION_INVALID", "WORKFLOW_SCRIPTS_DISABLED"]) assert.equal(workflowCommandStatus(code), 422, code);
    assert.equal(workflowCommandStatus("REVISION_LIMIT"), 429);
    for (const code of ["REVISION_STALE", "DEFINITION_DELETED", "DEFINITION_EXISTS", "DEFINITION_IN_USE", "SESSION_NOT_LIVE",
        "REVISION_REQUIRED", "OPERATION_CONFLICT"]) {
        assert.equal(workflowCommandStatus(code), 409, code);
    }
    // Decision: a save or Start the current Cluster Decision Default does not allow conflicts with the deployment's state (409);
    // a Decision capability that cannot be read now is unavailable (503), never a fallback.
    assert.equal(workflowCommandStatus("WORKFLOW_DECISION_MODEL_UNAVAILABLE"), 409);
    assert.equal(workflowCommandStatus("WORKFLOW_DECISION_CAPABILITY_UNREADABLE"), 503);
});

test("words and digests: who saved a revision, the session's ended states, a save's request digest", () => {
    assert.equal(sessionActorWords({ kind: "session", sessionId: "c" }), "the session");
    assert.equal(sessionActorWords({ kind: "user", provider: "p", subject: "s", display: "Ada Lovelace" }), "Ada Lovelace");
    assert.equal(sessionActorWords({ kind: "user", provider: "p", subject: "s" }), "a person");
    assert.equal(sessionActorWords({ kind: "system", name: "imported" }), "the import of stage 1 Workflows");
    assert.deepEqual([...OWNER_SESSION_ENDED_STATES], ["completed", "cancelled", "failed"]);
    const digest = sessionSaveRequestSha256({ name: "n", yamlSha256: "h", expected: { definitionId: "d", revision: 2 } });
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.notEqual(digest, sessionSaveRequestSha256({ name: "n", yamlSha256: "h", expected: { definitionId: "d", revision: 3 } }), "the guard is part of it");
    assert.notEqual(digest, sessionSaveRequestSha256({ name: "n", yamlSha256: "h", expected: null }));
});

test("the session definition tables (migration 0088 makes them, 0089 names them): one live definition per name; the owner-session-ended trigger", () => {
    // Migration 0088 is unchanged: it creates the tables and the trigger under their first names.
    const sql = workflowMigration("s")[0];
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS workflow_chat_definitions_live_name\s+ON "s"\.workflow_chat_definitions \(owner_session_id, name\) WHERE deleted_at IS NULL;/);
    assert.match(sql, /CONSTRAINT workflow_chat_revisions_valid_ir CHECK \(valid = \(ir IS NOT NULL AND ir_sha256 IS NOT NULL\)\)/);
    assert.match(sql, /CREATE TRIGGER workflow_chat_ended\s+AFTER UPDATE OF state, deleted_at ON "s"\.sessions/);
    assert.match(sql, /WHEN \(NEW\.session_kind IS DISTINCT FROM 'workflow'/);
    assert.match(sql, /ELSIF NEW\.state IN \('completed', 'cancelled', 'failed'\)/);
    // Migration 0089 renames them; the trigger's function, renamed, names the renamed table.
    const names = workflowSessionNamesMigration("s");
    assert.match(names, /'workflow_chat_' \|\| v_old, 'session_workflow_' \|\| v_old/);
    assert.match(names, /ALTER TRIGGER workflow_chat_ended ON "s"\.sessions RENAME TO workflow_owner_session_ended;/);
    assert.match(names, /CREATE OR REPLACE FUNCTION "s"\.workflow_on_owner_session_ended\(\)[\s\S]*UPDATE "s"\.session_workflow_definitions\s+SET deleted_at = now\(\), deleted_by = '\{"kind":"system","name":"owner-session-deleted"\}'/);
    assert.doesNotMatch(names, /CONCURRENTLY/);
});

test("declarations: workflow_definition and update_workflow are declared inside a Workflow (spawn_workflow is not)", () => {
    assert.ok(WORKFLOW_DEFINITION_TOOLS.includes("workflow_definition"));
    const names = defs => defs.map(def => def.name);
    const outside = names(ManagedSession.subAgentToolDefs());
    assert.ok(outside.includes("workflow_definition"));
    assert.ok(!outside.includes("spawn_workflow"));
    const inside = names(ManagedSession.subAgentToolDefs({ workflowInsideWorkflow: true }));
    assert.ok(inside.includes("workflow_definition"));
    assert.ok(inside.includes("update_workflow"));
    assert.ok(!inside.includes("spawn_workflow"));
    assert.ok(inside.includes("read_workflow"));
});

test("spawnTargetsOfIr / matchingSpawnStatesOfIr: top-level, parallel forEach, named branches, by name or id, and static-only compiler rule", () => {
    const targetId = "550e8400-e29b-41d4-a716-446655440000";
    const compiled = compileWorkflow(`
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: multi-spawn, version: "1.0.0" }
initial: top_name
states:
  top_name:
    type: spawn
    definition: leaf-target
    transition: { next: { started: top_id, failure: fail } }
  top_id:
    type: spawn
    definition: "${targetId}"
    transition: { next: { started: fan_items, failure: fail } }
  fan_items:
    type: parallel
    forEach: [1, 2]
    concurrency: 2
    join: all_required
    failFast: false
    body:
      initial: lane_spawn
      states:
        lane_spawn:
          type: spawn
          definition: leaf-target
          transition: { next: { started: lane_done, failure: lane_fail } }
        lane_done: { type: terminal, outcome: succeeded }
        lane_fail: { type: terminal, outcome: failed }
    transition: { next: { joined: fan_branches, blocked: fail, failure: fail } }
  fan_branches:
    type: parallel
    concurrency: 2
    join: all_required
    failFast: false
    branches:
      alpha:
        initial: branch_spawn_a
        states:
          branch_spawn_a:
            type: spawn
            definition: "${targetId}"
            transition: { next: { started: a_done, failure: a_fail } }
          a_done: { type: terminal, outcome: succeeded }
          a_fail: { type: terminal, outcome: failed }
      beta:
        initial: branch_spawn_b
        states:
          branch_spawn_b:
            type: spawn
            definition: unrelated-child
            transition: { next: { started: b_done, failure: b_fail } }
          b_done: { type: terminal, outcome: succeeded }
          b_fail: { type: terminal, outcome: failed }
    transition: { next: { joined: done, blocked: fail, failure: fail } }
  done: { type: terminal, outcome: succeeded }
  fail: { type: terminal, outcome: failed }
`);
    assert.equal(compiled.valid, true, JSON.stringify(compiled.diagnostics));
    const allTargets = spawnTargetsOfIr(compiled.ir);
    assert.deepEqual(allTargets, [
        { stateId: "top_name", definition: "leaf-target" },
        { stateId: "top_id", definition: targetId },
        { stateId: "lane_spawn", definition: "leaf-target" },
        { stateId: "branch_spawn_a", definition: targetId },
        { stateId: "branch_spawn_b", definition: "unrelated-child" },
    ]);
    assert.deepEqual(
        matchingSpawnStatesOfIr(compiled.ir, { definitionId: targetId, name: "leaf-target" }),
        ["top_name", "top_id", "lane_spawn", "branch_spawn_a"],
    );
    assert.deepEqual(
        matchingSpawnStatesOfIr(compiled.ir, { definitionId: "other-id", name: "unrelated-child" }),
        ["branch_spawn_b"],
    );
    // Synthetic IR with a dynamic binding is ignored defensively; compiler itself also refuses dynamic spawn.definition.
    assert.deepEqual(
        matchingSpawnStatesOfIr({ nodes: { dyn: { id: "dyn", type: "spawn", definition: "${inputs.def}" } } },
            { definitionId: "${inputs.def}", name: "${inputs.def}" }),
        [],
    );
    const dynamicCompile = compileWorkflow(`
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: dyn-spawn, version: "1.0.0" }
initial: s
states:
  s: { type: spawn, definition: "\${inputs.target}", transition: { next: { started: d, failure: f } } }
  d: { type: terminal, outcome: succeeded }
  f: { type: terminal, outcome: failed }
`);
    assert.equal(dynamicCompile.valid, false);
    assert.ok(dynamicCompile.diagnostics.some(d => d.code === "WORKFLOW_FIELD_INVALID" && d.path === "states.s.definition"));

    // workflow-tools skill DEFINITION_IN_USE row states the spawn-state refusal and fits the 20,480-byte cap.
    const skill = fs.readFileSync(new URL("../../plugins/workflow/skills/workflow-tools/SKILL.md", import.meta.url), "utf8");
    assert.ok(Buffer.byteLength(skill, "utf8") <= 20_480, `workflow-tools SKILL.md is ${Buffer.byteLength(skill, "utf8")} bytes`);
    const inUseRow = skill.split(/\r?\n/).find(line => line.startsWith("| `DEFINITION_IN_USE` |")) ?? "";
    assert.match(inUseRow, /spawn/i);
    assert.doesNotMatch(inUseRow, /Also keep defs named by active/);
});

