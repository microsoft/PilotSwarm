/**
 * An agent's test of a revision (definition-test.ts), its gaps G1-G5, without a database:
 * - G1: a receive fixture (operation receive) is parsed only for an agent's test; the test gives it to its receive state as a
 *   real message comes (sendTypedWorkflowInput: the run's contract check and acceptInput), before its clock moves; without one,
 *   a receive with a deadline still has its clock moved and one without fails TEST_STUCK, naming the fixture to add; a message
 *   the receive refuses fails the test at once (TEST_ANSWER_REFUSED).
 * - G2: a fixture's `visit` answers only that visit (exact arguments and visit, then exact arguments, then visit, then any).
 * - G3: the report lists the calls a prepared answer gave of tools the session lacks (its grant, as the bench keeps it).
 *   RLR-F5: a grant it cannot read (or check) is said (needsToolAtRunTime null, toolsUnchecked), never an empty list.
 * - G4: `expect` (a terminal state or an outcome) decides pass; without it, outcome succeeded as before.
 * - G5: each step's predecessor and route, branch and input; an unanswered call's exact fixture skeleton.
 * The runs themselves are test/local/workflow-definition-test-gaps.test.js.
 *
 * Run: node --test test/unit/workflow-definition-test-gaps.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { matchTestFixture, parseTestFixtures, storedTestAdmission, storedTestFixtures, testFixturesAdmissionText, testResultFor } from "../../dist/workflow/test-mode.js";
import { parse as parseYaml } from "yaml";
import { workflowDefinitionFromTool, workflowDefinitionToolSpec } from "../../dist/workflow/definition-tool.js";
import {
    definitionTestBench, definitionTestBinding, definitionTestFixtureSkeleton, definitionTestReport, parseDefinitionTestExpect, waitSessionWorkflowTest,
} from "../../dist/workflow/definition-test.js";
import { evaluateBindingTemplate } from "../../dist/workflow/bindings.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { canonicalJson, parseStoredJson } from "../../dist/workflow/json.js";
import { WorkflowStore, WORKFLOW_TEST_EPOCH, WORKFLOW_TEST_OPERATIONS } from "../../dist/workflow/store.js";
import { WORKFLOW_TEST_BENCH_KIND } from "../../dist/workflow/test-bench.js";
import { WORKFLOW_TOOL_POLICY } from "../../dist/workflow/tool-policy.js";
import { createWorkflow, previewWorkflowAgentVersions, sendTypedWorkflowInput } from "../../dist/workflow/service.js";
import { workflowSessionGuidance, WORKFLOW_SESSION_GUIDANCE } from "../../dist/workflow/guidance.js";
import { normalizeDecisionResponse } from "../../dist/decision-provider.js";
import { branchScopeId, registerWorkflow, WORKFLOW_ACTIVITIES } from "../../dist/workflow/runtime.js";
import fs from "node:fs";
import { defaultIdentityFakes } from "../helpers/identity-registry.mjs";

const sha = text => createHash("sha256").update(text).digest("hex");
const ok = (kind = "success", value = null) => ({ kind, value });
const untouchable = what => new Proxy({}, { get: (_target, name) => { throw new Error(`${what}.${String(name)} was used`); } });
const fixtureOperationList = text => text.match(/^- `operation`[^\n]*(?:\n  [^\n]+)*/m)?.[0] ?? "";
const dedicatedGuide = "../../plugins/workflow/test-mode-skills/workflow-testing/SKILL.md";

test("the public and hidden fixture guides cover every exported operation and preserve approval fixtures", () => {
    assert.ok(WORKFLOW_TEST_OPERATIONS.includes("decision"), JSON.stringify(WORKFLOW_TEST_OPERATIONS));
    for (const relative of [
        "../../plugins/workflow/skills/workflow-tools/SKILL.md",
        dedicatedGuide,
    ]) {
        const text = fs.readFileSync(new URL(relative, import.meta.url), "utf8");
        const bytes = Buffer.byteLength(text, "utf8");
        assert.ok(bytes <= 20_480, `${relative}: ${bytes} bytes`);
        const operations = fixtureOperationList(text);
        for (const operation of WORKFLOW_TEST_OPERATIONS) {
            assert.ok(operations.includes(`\`${operation}\``), `${relative}: operation list omits ${operation}`);
        }
        assert.match(text.replace(/\s+/g, " "), /[Rr]ejection needs a nonblank reason of at most 2,000 characters/, relative);
        const example = text.match(/^- \{ operation: approval, .+$/m)?.[0];
        assert.ok(example, relative);
        const [fixture] = parseTestFixtures(parseYaml(example));
        assert.equal(fixture.operation, "approval", relative);
        assert.equal(fixture.state, "consent", relative);
        const result = testResultFor({ operation: fixture.operation, interceptionId: "consent-1/approval", arguments: null },
            { type: "approval", id: fixture.state }, { schemaDefs: {}, contracts: {} }, "docs-fixture", fixture.response);
        assert.equal(result.outcome, "approved", relative);
        assert.deepEqual(JSON.parse(result.valueText),
            { mocked: true, interceptionId: "consent-1/approval", decision: "approved", reason: null }, relative);
        if (relative === dedicatedGuide) assert.match(text, /\| Approval \|/, relative);
    }
});

test("the dedicated guide has strict YAML front matter with its testing pointers", () => {
    const text = fs.readFileSync(new URL(dedicatedGuide, import.meta.url), "utf8");
    const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1];
    assert.ok(front, "workflow-testing front matter");
    const { name, description } = parseYaml(front);
    assert.equal(name, "workflow-testing");
    assert.match(description, /interception ids/);
    assert.match(description, /what a test run does not prove/);
});

test("the guide's raw Decision fixture matches the compiled route and produces semantic output", () => {
    const text = fs.readFileSync(new URL(dedicatedGuide, import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const example = text.match(/^### Decision fixture\n([\s\S]*?)(?=^#{2,3} )/m)?.[1];
    assert.ok(example, "the dedicated guide pairs the Decision fixture with its Workflow");
    const yaml = example.match(/^```yaml\n([\s\S]*?)^```/m)?.[1];
    const json = example.match(/^```json\n([\s\S]*?)^```/m)?.[1];
    assert.ok(yaml && json, "the example has a Workflow and raw Decision fixture");

    const { valid, ir, irSha256, diagnostics } = compileWorkflow(yaml);
    assert.ok(valid && ir, JSON.stringify(diagnostics));
    const route = ir.nodes[ir.initial];
    assert.equal(route.id, "route");
    assert.equal(route.type, "decision");
    const scope = { inputs: {}, input: null, kv: {}, runtime: {} };
    const incoming = evaluateBindingTemplate(ir.initialInput, scope);
    const input = evaluateBindingTemplate(route.input, { ...scope, input: incoming });
    const fixtures = parseTestFixtures([JSON.parse(json)]);
    const effect = { operation: "decision", tool: null, state: route.id, argumentsSha256: sha(canonicalJson(input)), visit: 1 };
    const fixture = matchTestFixture(fixtures, effect);
    assert.ok(fixture, "the fixture answers the documented state's evaluated input");
    assert.equal(matchTestFixture(fixtures, { ...effect, argumentsSha256: sha(canonicalJson({ ticket: "Another ticket" })) }), null,
        "the fixture does not answer a different input");

    const model = "azure-foundry:ps-decision-1-1";
    const result = testResultFor({
        operation: effect.operation, interceptionId: "route-1/decision",
        arguments: { model, state: input, question: route.question, timeoutMs: route.timeoutSeconds * 1_000 },
    }, route, ir, irSha256, fixture.response);
    assert.equal(result?.outcome, "billing");
    assert.equal(result.resultKind, "business");
    assert.equal(result.winner, "test");
    assert.deepEqual(JSON.parse(result.valueText), {
        questionType: "choice", outcome: "billing", selection: "billing", confidence: 0.93,
        probabilities: { engineering: 0.03, billing: 0.93, support: 0.04 },
        policy: { minimumProbability: 0.8, uncertain: false }, model: { qualified: model },
    });
});

// ─── G2: visit ───

test("G2: a fixture's visit answers that visit only; exact arguments and visit, then exact arguments, then visit, then any", () => {
    const fixtures = parseTestFixtures([
        { tool: "read_build", response: ok("success", "any") },
        { tool: "read_build", visit: 2, response: ok("success", "visit 2") },
        { tool: "read_build", arguments: { id: 1 }, response: ok("success", "args") },
        { tool: "read_build", arguments: { id: 1 }, visit: 3, response: ok("success", "args visit 3") },
    ]);
    const effect = (visit, args = { id: 9 }) => ({ operation: "tool.call", tool: "read_build", state: null, argumentsSha256: sha(canonicalJson(args)), visit });
    const value = (visit, args) => matchTestFixture(fixtures, effect(visit, args))?.response.value ?? null;
    assert.equal(value(1), "any", "no fixture for visit 1: the one for any visit");
    assert.equal(value(2), "visit 2", "the visit's fixture wins over the one for any visit, whatever the order");
    assert.equal(value(3, { id: 1 }), "args visit 3", "exact arguments and visit first");
    assert.equal(value(2, { id: 1 }), "args", "exact arguments (any visit) before a visit's fixture without arguments");
    assert.equal(value(null), "any", "an effect with no visit takes only fixtures for any visit");
    // Negative control: without the any-visit fixtures, another visit has no answer.
    const only = parseTestFixtures([{ operation: "agent", state: "judge", visit: 1, response: ok("success", { outcome: "again", output: null }) }]);
    const agent = visit => matchTestFixture(only, { operation: "agent", tool: null, state: "judge", argumentsSha256: sha("null"), visit });
    assert.equal(agent(1).response.value.outcome, "again");
    assert.equal(agent(2), null, "a fixture for visit 1 never answers visit 2");
    assert.equal(agent(null), null);
});

test("G2: visit is 1 to 10000; a fixture without one keeps its stored form (no visit key); stored visits are read back and checked", () => {
    for (const visit of [0, -1, 1.5, "2", 10_001, true]) {
        assert.throws(() => parseTestFixtures([{ tool: "x", visit, response: ok() }]), /visit must be the visit it answers/, String(visit));
    }
    const [plain, visited] = parseTestFixtures([{ tool: "x", response: ok() }, { tool: "x", visit: 4, response: ok() }]);
    assert.equal(Object.hasOwn(plain, "visit"), false, "the stored form (and a test's request digest) of a fixture without visit is unchanged");
    assert.equal(canonicalJson(plain), canonicalJson({ operation: "tool.call", tool: "x", state: null, argumentsSha256: null, response: ok() }));
    assert.equal(visited.visit, 4);
    const stored = storedTestFixtures(JSON.parse(canonicalJson([plain, visited])));
    assert.deepEqual(stored.map(item => item.visit ?? null), [null, 4]);
    assert.throws(() => storedTestFixtures([{ ...JSON.parse(canonicalJson(visited)), visit: 0 }]), /invalid shape/);
});

// ─── G1: receive fixtures, parsing ───

test("script fixture selectors validate bounds and round-trip without changing legacy stored bytes", () => {
    const raw = { tool: "read_job", response: ok() };
    const [legacy] = parseTestFixtures([raw]);
    assert.equal(canonicalJson(legacy), canonicalJson({
        operation: "tool.call", tool: "read_job", state: null, argumentsSha256: null, response: ok(),
    }));
    assert.deepEqual(parseTestFixtures([{ ...raw, call: null }]), [legacy]);
    for (const call of [0, -1, 1.5, "2", true, 101, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => parseTestFixtures([{ ...raw, call }]), /call must be the script visit's tool-call number/);
        assert.throws(() => storedTestFixtures([{ ...legacy, call }]), /invalid shape/);
    }
    for (const state of ["", " ", "s".repeat(257), null, 2, true]) {
        assert.throws(() => parseTestFixtures([{ ...raw, state }]), /state must name the script state/);
    }
    for (const operation of [...WORKFLOW_TEST_OPERATIONS.filter(op => op !== "tool.call"), "receive"]) {
        assert.throws(() => parseTestFixtures([{ operation, state: "step", call: 1, response: ok() }], { receive: true }), /call is only valid/);
        assert.throws(() => storedTestFixtures([{ ...legacy, operation, tool: null, state: "step", call: 1 }]), /invalid shape/);
    }
    for (const call of [1, 100]) {
        const parsed = parseTestFixtures([{ ...raw, state: "s".repeat(256), visit: 10_000, call }]);
        assert.deepEqual(storedTestFixtures(JSON.parse(canonicalJson(parsed))), parsed);
    }
});

test("script selectors keep argument/visit priority, then prefer state, call and finally list order", () => {
    const args = { id: 7 };
    const effect = { operation: "tool.call", tool: "read_job", state: "prepare", visit: 2, call: 3, argumentsSha256: sha(canonicalJson(args)) };
    const priority = [];
    for (const exactArgs of [true, false]) for (const visit of [true, false])
        for (const state of [true, false]) for (const call of [true, false]) {
            priority.push({ tool: "read_job", ...(exactArgs ? { arguments: args } : {}), ...(visit ? { visit: 2 } : {}),
                ...(state ? { state: "prepare" } : {}), ...(call ? { call: 3 } : {}), response: ok("success", priority.length) });
        }
    for (let first = 0; first < priority.length; first++) {
        const fixtures = parseTestFixtures(priority.slice(first).reverse());
        assert.equal(matchTestFixture(fixtures, effect)?.response.value, first, `priority tier ${first}`);
    }
    const scoped = parseTestFixtures([{ ...priority[0], response: ok("success", "first") }, { ...priority[0], response: ok("success", "second") }]);
    for (let repeat = 0; repeat < 3; repeat++) assert.equal(matchTestFixture(scoped, effect)?.response.value, "first", "never consumed");
    for (const change of [{ state: "other" }, { state: null }, { call: 4 }, { call: null }, { visit: 1 },
        { tool: "other" }, { argumentsSha256: sha("{}") }]) {
        assert.equal(matchTestFixture(scoped, { ...effect, ...change }), null, JSON.stringify(change));
    }
    const legacy = parseTestFixtures([{ tool: "read_job", response: ok("success", "legacy") }]);
    assert.equal(matchTestFixture(legacy, effect)?.response.value, "legacy");
});

test("stored test admission keeps legacy lists and validates the explicit new numbering version", () => {
    const fixtures = parseTestFixtures([{ tool: "read_job", response: ok("success", "answer") }]);
    const legacy = canonicalJson(fixtures);
    assert.deepEqual(storedTestAdmission(JSON.parse(legacy)), { fixtures, callNumbering: "legacy" });
    const admitted = JSON.parse(testFixturesAdmissionText(fixtures));
    assert.deepEqual(storedTestAdmission(admitted), { fixtures, callNumbering: "admitted" });
    assert.deepEqual(storedTestFixtures(admitted), fixtures, "agent, node and report readers see only fixtures");
    assert.equal(canonicalJson(fixtures), legacy, "the public request/digest list is not mutated");
    assert.deepEqual(storedTestAdmission(JSON.parse(testFixturesAdmissionText([]))), { fixtures: [], callNumbering: "admitted" });
    for (const invalid of [null, {}, { fixtures }, { version: null, fixtures }, { version: "2", fixtures },
        { version: 3, fixtures }, { version: 2 }, { version: 2, fixtures: null }, { version: 2, fixtures, extra: true }]) {
        assert.throws(() => storedTestAdmission(invalid), { code: "WORKFLOW_STORE_CORRUPT" });
    }
});

test("test admission serialization preserves the fixture list's exact depth and byte limits", () => {
    const value = Array.from({ length: 61 }).reduce(value => [value], "leaf\u0000\ud800");
    const raw = [{ tool: "read_job", response: ok("success", value) }];
    const fixtures = parseTestFixtures(raw);
    const legacy = canonicalJson(fixtures);
    assert.deepEqual(parseStoredJson(legacy), fixtures);
    assert.equal(testFixturesAdmissionText(fixtures), `{"fixtures":${legacy},"version":2}`);
    assert.equal(canonicalJson(fixtures), legacy, "admission does not mutate the request digest's list");
    assert.throws(() => parseTestFixtures([{ ...raw[0], response: ok("success", [value]) }]), /nesting exceeds 64 levels/);
    assert.throws(() => testFixturesAdmissionText([{ ...fixtures[0], response: ok("success", [value]) }]), /nesting exceeds 64 levels/);
    assert.throws(() => parseStoredJson(testFixturesAdmissionText(fixtures)), /nesting exceeds 64 levels/,
        "unrelated stored JSON retains its original limit");
    const empty = [{ tool: "read_job", response: ok("success", "") }];
    const remaining = 256 * 1024 - Buffer.byteLength(canonicalJson(parseTestFixtures(empty)));
    const atLimit = [{ ...empty[0], response: ok("success", "x".repeat(remaining)) }];
    assert.equal(Buffer.byteLength(canonicalJson(parseTestFixtures(atLimit))), 256 * 1024);
    assert.throws(() => parseTestFixtures([{ ...empty[0], response: ok("success", "x".repeat(remaining + 1)) }]),
        /fixtures may be at most 262144 bytes/);
});

test("the store reads maximum-depth legacy and v2 fixtures without widening other envelopes", async () => {
    const value = Array.from({ length: 61 }).reduce(value => [value], "leaf\u0000\ud800");
    const fixtures = parseTestFixtures([{ tool: "read_job", response: ok("success", value) }]);
    let text;
    const store = new WorkflowStore({ query: async () => ({ rows: [{ mode: "test", test_fixtures: text }] }) }, "fixture_depth");
    for (const [stored, callNumbering] of [[fixtures, "legacy"], [{ version: 2, fixtures }, "admitted"]]) {
        text = JSON.stringify(stored);
        assert.deepEqual(storedTestAdmission(await store.readTestFixtures("run")), { fixtures, callNumbering });
    }
    const tooDeep = [{ ...fixtures[0], response: ok("success", [value]) }];
    for (const stored of [tooDeep, { version: 2, fixtures: tooDeep }, { version: 3, fixtures },
        { version: 2, fixtures, extra: true }]) {
        text = JSON.stringify(stored);
        await assert.rejects(store.readTestFixtures("run"), /nesting exceeds 64 levels/);
    }
    for (const stored of [{}, { version: 3, fixtures: [] }, { version: 2, fixtures: null },
        { version: 2, fixtures: [], extra: true }]) {
        text = JSON.stringify(stored);
        const parsed = await store.readTestFixtures("run");
        assert.throws(() => storedTestAdmission(parsed), { code: "WORKFLOW_STORE_CORRUPT" });
    }
    text = "{";
    await assert.rejects(store.readTestFixtures("run"), /stored JSON does not parse/);
    for (text of [null, "null"]) assert.deepEqual(await store.readTestFixtures("run"), []);
});

for (const generation of ["legacy", "admitted"]) for (const identical of [false, true]) {
    test(`${generation} script redelivery preserves persisted answers after an oversized refusal (${identical ? "identical" : "different"} calls)`, async () => {
        const firstCall = generation === "legacy" ? 2 : 1;
        const secondTool = identical ? "read_job" : "audit";
        const node = { id: "prepare", type: "script", outcomes: ["done"], timeoutSeconds: 10,
            source: 'try { await callTool("read_job", { payload: "x".repeat(300 * 1024) }); }\n'
                + 'catch (error) { if (!error.message.includes("the limit is 262144")) throw error; }\n'
                + 'const first = await callTool("read_job", { id: 7 });\n'
                + `const second = await callTool("${secondTool}", { id: 7 });\nawait setResult("done", { first, second });` };
        // An earlier worker persisted these replies, then crashed before the script result was stored.
        const records = new Map([["read_job", "X"], [secondTool, "Y"]].map(([tool, value], i) => [
            `execution/call-${firstCall + i}`, { interceptionId: `execution/call-${firstCall + i}`, tool,
                argumentsSha256: sha('{"id":7}'), state: "responded", response: ok("success", value) },
        ]));
        const calls = [];
        let entries = 0, executorOpenings = 0, controllerVersion = "1.0.0";
        let persisted = generation === "legacy" ? [] : JSON.parse(testFixturesAdmissionText([]));
        const store = {
            readNodeExecution: async () => ({ nodeExecutionId: "execution", nodeId: "prepare", ordinal: 1, scopeId: "root",
                runId: "run", nodeType: "script", state: "pending", kvRevision: null, input: {} }),
            readRun: async () => ({ runId: "run", workflowSessionId: "workflow", mode: "test", status: "running",
                revision: 1, irSha256: "a".repeat(64), inputs: {}, controllerVersion }),
            readRevisionIr: async () => ({ name: "test", version: "1", nodes: { prepare: node }, schemaDefs: {} }),
            readDefinition: async () => ({ parentSessionId: "parent" }),
            readTestFixtures: async () => structuredClone(persisted),
            recordSessionEvents: async () => {}, isNodePending: async () => true,
            enterScript: async (_id, start) => { entries++; start(entries); return { entered: true }; },
            interceptToolCall: async input => {
                calls.push(input.call);
                const record = records.get(`${input.nodeExecutionId}/call-${input.call}`);
                assert.ok(record, `must reuse the stored identity, not allocate call ${input.call}`);
                return { record, inserted: false, mismatch: record.tool !== input.tool || record.argumentsSha256 !== sha(input.argumentsText) };
            },
        };
        const worker = () => {
            const activities = new Map();
            registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
                store, catalog: defaultIdentityFakes({}), enabled: () => true,
                resolveToolBinding: async () => ({ tools: ["read_job", "audit"].map(name => ({ name, schemaHash: "h" })), excludedTools: [] }),
                openToolExecutor: async () => { executorOpenings++; assert.fail("test opened a live tool executor"); },
            });
            return () => activities.get(WORKFLOW_ACTIVITIES.runScript)({ isCancelled: () => false, traceWarn: () => {} },
                { runId: "run", nodeExecutionId: "execution", controllerInstanceId: "controller" });
        };
        for (const version of ["1.0.0", "1.3.0"]) {
            controllerVersion = version;
            const { result } = await worker()();
            assert.equal(result.outcome, "done", JSON.stringify(result));
            assert.deepEqual(JSON.parse(result.valueText), { first: "X", second: "Y" });
        }
        assert.deepEqual(calls, [firstCall, firstCall + 1, firstCall, firstCall + 1]);
        assert.equal(records.size, 2);
        assert.equal(executorOpenings, 0);
        persisted = { version: 99, fixtures: [] };
        await assert.rejects(worker()(), { code: "WORKFLOW_STORE_CORRUPT" });
        store.readTestFixtures = async () => { throw new Error("admission unavailable"); };
        await assert.rejects(worker()(), /admission unavailable/);
        assert.equal(entries, 2, "unknown or unavailable admission must fail before script entry");
    });
}

test("script runtime uses per-execution call identities for state/visit selection, replay and independent branches", async () => {
    const activities = new Map(), records = new Map(), selected = [];
    const nodes = Object.fromEntries(["prepare", "next"].map(id => [id, { id, type: "script", outcomes: ["done"], timeoutSeconds: 10,
        source: 'const first = await callTool("read_job", { id: 7 });\nawait callTool("audit", {});\n'
            + 'const second = await callTool("read_job", { id: 7 });\nawait setResult("done", { first, second });' }]));
    const executions = Object.fromEntries([
        ["root-1", "prepare", 1, "root"], ["root-2", "prepare", 2, "root"], ["next-1", "next", 1, "root"],
        ["branch-a", "prepare", 1, branchScopeId("nx-fa", 0)], ["branch-b", "prepare", 1, branchScopeId("nx-fa", 1)],
    ].map(([nodeExecutionId, nodeId, ordinal, scopeId]) => [nodeExecutionId, {
        nodeExecutionId, nodeId, ordinal, scopeId, runId: "run", nodeType: "script", state: "pending", kvRevision: null, input: {},
    }]));
    executions["nx-fa"] = { nodeExecutionId: "nx-fa", nodeId: "fan", nodeType: "parallel", runId: "run", scopeId: "root", input: [1, 2] };
    const fixtures = parseTestFixtures([
        { tool: "audit", response: ok() },
        ...[["prepare", 1, null, "prepared"], ["prepare", 2, "prepared", "updated"], ["next", 1, "updated", "done"]]
            .flatMap(([state, visit, first, second]) => [1, 3].map((call, index) =>
                ({ tool: "read_job", arguments: { id: 7 }, state, visit, call, response: ok("success", index ? second : first) }))),
    ]);
    const store = {
        readNodeExecution: async id => executions[id],
        readRun: async () => ({ runId: "run", workflowSessionId: "workflow", mode: "test", status: "running", revision: 1, irSha256: "a".repeat(64), inputs: {} }),
        readRevisionIr: async () => ({ name: "test", version: "1", nodes, schemaDefs: {} }),
        readDefinition: async () => ({ parentSessionId: "parent" }),
        readTestFixtures: async () => JSON.parse(testFixturesAdmissionText(fixtures)),
        recordSessionEvents: async () => {}, isNodePending: async () => true,
        enterScript: async (_id, start) => { start(1); return { entered: true }; },
        interceptToolCall: async input => {
            const key = `${input.nodeExecutionId}/call-${input.call}`;
            assert.ok(input.fixture, `missing fixture for ${key}`);
            selected.push([key, JSON.parse(input.fixture.valueText)]);
            const old = records.get(key);
            if (old) return { record: old, inserted: false, mismatch: false };
            const record = { interceptionId: key, state: "responded", response: { kind: input.fixture.kind, value: JSON.parse(input.fixture.valueText) } };
            records.set(key, record);
            return { record, inserted: true, mismatch: false };
        },
    };
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store, catalog: defaultIdentityFakes({}), enabled: () => true, resolveToolBinding: async () => null,
        openToolExecutor: async () => { assert.fail("test opened a live tool executor"); },
    });
    const run = async id => {
        const result = await activities.get(WORKFLOW_ACTIVITIES.runScript)({ isCancelled: () => false, traceWarn: () => {} },
            { runId: "run", nodeExecutionId: id, controllerInstanceId: "controller" });
        assert.equal(result.result.outcome, "done", JSON.stringify(result));
        return JSON.parse(result.result.valueText);
    };
    assert.deepEqual(await run("root-1"), { first: null, second: "prepared" });
    assert.deepEqual(await run("root-1"), { first: null, second: "prepared" });
    assert.equal(records.size, 3, "replay reuses three interception identities");
    assert.deepEqual(selected.slice(0, 3), selected.slice(3, 6), "fixture selection itself is replay-stable");
    assert.deepEqual(await run("root-2"), { first: "prepared", second: "updated" });
    assert.deepEqual(await run("next-1"), { first: "updated", second: "done" });
    assert.deepEqual(await Promise.all([run("branch-a"), run("branch-b")]),
        [{ first: null, second: "prepared" }, { first: null, second: "prepared" }]);
    executions["root-2"].ordinal = 3;
    const missing = await activities.get(WORKFLOW_ACTIVITIES.runScript)({ isCancelled: () => false, traceWarn: () => {} },
        { runId: "run", nodeExecutionId: "root-2", controllerInstanceId: "controller" });
    assert.equal(missing.result.resultKind, "runtime_error", "an unmatched call with no grant fails closed");
    assert.match(missing.result.valueText, /no delegated tool grant/);
});

test("a caught admitted fixture error consumes call 1; an identical retry needs its own call 2 answer", async () => {
    for (const answerRetry of [true, false]) {
        const activities = new Map(), records = new Map();
        let executorOpenings = 0;
        const node = { id: "prepare", type: "script", outcomes: ["done"], timeoutSeconds: 10,
            source: 'let caught = null;\ntry { await callTool("read_job", { id: 7 }); }\n'
                + 'catch (error) { caught = error.message; }\n'
                + 'if (caught !== "execution_failed: fixture failed") throw new Error("unexpected first answer: " + caught);\n'
                + 'const second = await callTool("read_job", { id: 7 });\nawait setResult("done", { caught, second });' };
        const fixtures = parseTestFixtures([
            { tool: "read_job", state: "prepare", arguments: { id: 7 }, call: 1,
                response: ok("error", { code: "execution_failed", message: "fixture failed" }) },
            ...(answerRetry ? [{ tool: "read_job", state: "prepare", arguments: { id: 7 }, call: 2,
                response: ok("success", { status: "recovered" }) }] : []),
        ]);
        const store = {
            readNodeExecution: async () => ({ nodeExecutionId: "execution", nodeId: "prepare", ordinal: 1, scopeId: "root",
                runId: "run", nodeType: "script", state: "pending", kvRevision: null, input: {} }),
            readRun: async () => ({ runId: "run", workflowSessionId: "workflow", mode: "test", status: "running",
                revision: 1, irSha256: "a".repeat(64), inputs: {} }),
            readRevisionIr: async () => ({ name: "test", version: "1", nodes: { prepare: node }, schemaDefs: {} }),
            readDefinition: async () => ({ parentSessionId: "parent" }),
            readTestFixtures: async () => JSON.parse(testFixturesAdmissionText(fixtures)),
            recordSessionEvents: async () => {}, isNodePending: async () => true,
            enterScript: async (_id, start) => { start(1); return { entered: true }; },
            interceptToolCall: async input => {
                const key = `${input.nodeExecutionId}/call-${input.call}`;
                assert.equal(input.tool, "read_job");
                assert.deepEqual(JSON.parse(input.argumentsText), { id: 7 });
                assert.ok(input.fixture, `missing fixture for ${key}`);
                assert.equal(records.has(key), false, "the retry must have a distinct durable identity");
                const record = { interceptionId: key, state: "responded",
                    response: { kind: input.fixture.kind, value: JSON.parse(input.fixture.valueText) } };
                records.set(key, record);
                return { record, inserted: true, mismatch: false };
            },
        };
        registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
            store, catalog: defaultIdentityFakes({}), enabled: () => true, resolveToolBinding: async () => null,
            openToolExecutor: async () => { executorOpenings += 1; assert.fail("test opened a live tool executor"); },
        });
        const { result } = await activities.get(WORKFLOW_ACTIVITIES.runScript)({ isCancelled: () => false, traceWarn: () => {} },
            { runId: "run", nodeExecutionId: "execution", controllerInstanceId: "controller" });
        assert.equal(executorOpenings, 0);
        assert.deepEqual([...records.keys()], answerRetry ? ["execution/call-1", "execution/call-2"] : ["execution/call-1"]);
        assert.deepEqual(records.get("execution/call-1").response, ok("error", { code: "execution_failed", message: "fixture failed" }));
        if (answerRetry) {
            assert.deepEqual(records.get("execution/call-2").response, ok("success", { status: "recovered" }));
            assert.equal(result.outcome, "done", JSON.stringify(result));
            assert.deepEqual(JSON.parse(result.valueText), { caught: "execution_failed: fixture failed", second: { status: "recovered" } });
        } else {
            assert.equal(result.resultKind, "runtime_error");
            assert.match(result.valueText, /no delegated tool grant/, "missing call 2 fails closed instead of reusing call 1's error");
        }
    }
});

test("an unanswered script fixture skeleton names its state, visit and durable call number", () => {
    const skeleton = definitionTestFixtureSkeleton({
        operation: "tool.call", tool: "read_job", arguments: { id: 7 }, interceptionId: "execution/call-3",
    }, { nodeId: "prepare", nodeType: "script", ordinal: 2, input: null });
    assert.deepEqual(skeleton, { operation: "tool.call", tool: "read_job", state: "prepare", visit: 2, call: 3,
        arguments: { id: 7 }, response: ok("success", "<what the tool returns>") });
    assert.equal(parseTestFixtures([skeleton])[0].call, 3);
});

test("G1: a receive fixture is parsed only for an agent's test: a state, the message as a success value, no arguments", () => {
    const receive = { operation: "receive", state: "await_event", response: ok("success", { buildId: 7 }) };
    // update_workflow's test takes no receive fixture (nothing gives it there).
    assert.throws(() => parseTestFixtures([receive]), {
        code: "WORKFLOW_COMMAND_INVALID",
        message: `fixtures[0].operation must be one of ${WORKFLOW_TEST_OPERATIONS.join(", ")}.`,
    });
    const [parsed] = parseTestFixtures([receive], { receive: true });
    assert.deepEqual([parsed.operation, parsed.state, parsed.tool, parsed.argumentsSha256], ["receive", "await_event", null, null]);
    assert.equal(storedTestFixtures(JSON.parse(canonicalJson([parsed])))[0].operation, "receive");
    for (const [fixture, words] of [
        [{ ...receive, arguments: {} }, /gives the message as its response's value, not arguments/],
        [{ ...receive, response: { kind: "error", value: { code: "execution_failed", message: "m" } } }, /response is \{ kind: success, value: <the message> \}/],
        [{ operation: "receive", tool: "x", response: ok() }, /needs state/],
    ]) {
        assert.throws(() => parseTestFixtures([fixture], { receive: true }), words);
    }
});

test("G1: workflow_definition test parses receive fixtures (the start reads on); a fixture it refuses stops it first", async () => {
    const host = { store: untouchable("store"), catalog: untouchable("catalog"), duroxideClient: untouchable("duroxide"), requests: true };
    const call = args => workflowDefinitionFromTool({ operation: "test", name: "watch", ...args }, { callerSessionId: "chat", host, toolCallId: "c-1",
        owner: null, binding: async () => null }).then(text => JSON.parse(text));
    const accepted = await call({ fixtures: [{ operation: "receive", state: "await_event", visit: 2, response: ok("success", { buildId: 7 }) }] });
    assert.match(accepted.error.message, /^store\.\w+ was used$/, "parsed: the start went on to read the definition");
    const refused = await call({ fixtures: [{ operation: "receive", state: "await_event", arguments: {}, response: ok() }] });
    assert.equal(refused.error.code, "WORKFLOW_COMMAND_INVALID");
});

// ─── G1: the test gives a receive its message ───

const RECEIVER = ({ wait = false, from = "{ parent: true }" } = {}) => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: watch, version: "1.0.0" }
initial: await_event
schemas:
  BuildEvent: { type: object, additionalProperties: false, required: [buildId, state], properties: { buildId: { type: integer }, state: { type: string } } }
contracts:
  BuildEvent@1: { schema: { $ref: "#/schemas/BuildEvent" } }
states:
  await_event:
    type: messaging
    mode: receive
    contract: BuildEvent@1
    from: ${from}
    correlate: { buildId: 7 }
${wait ? "    wait: { seconds: 300 }\n" : ""}    transition: { next: { received: done${wait ? ", elapsed: done" : ""} } }
  done: { type: terminal, outcome: succeeded, output: "\${input}" }
`;

/** One wait of a test whose run waits at receive await_event (visit `ordinal`), with these fixtures: what it did, and its report. */
async function receiveTest(fixtures, { wait = false, ordinal = 1, from = null, lag = 0, graceMs = 600_000 } = {}) {
    const compiled = compileWorkflow(RECEIVER({ wait }));
    assert.equal(compiled.valid, true, JSON.stringify(compiled.diagnostics));
    const runRow = (extra = {}) => ({ runId: "run-1", workflowSessionId: "bench-1", mode: "test", status: "running", revision: 1, irSha256: compiled.irSha256,
        controllerInstanceId: "ctl-1", terminalOutcome: null, terminalNodeId: null, terminalError: null, stop: null, finishedAt: null,
        virtualNow: new Date(Date.parse(WORKFLOW_TEST_EPOCH)), createdAt: new Date(), ...extra });
    let current = runRow();
    const node = { nodeExecutionId: "nx-await", runId: "run-1", scopeId: "root", nodeId: "await_event", ordinal, nodeType: "messaging", state: "pending",
        predecessorId: null, arrivalRoute: null, input: null, inputSha256: sha("null"), outcome: null, resultKind: null, output: null, error: null, winner: null,
        receive: { contract: "BuildEvent@1", from: from ?? "chat", correlation: { buildId: 7 } },
        deadlineAt: wait ? new Date(Date.parse(WORKFLOW_TEST_EPOCH) + 300_000) : null };
    const did = { accepted: [], advanced: [], cancelled: [], woken: [] };
    // `lag`: the reads of the open steps after the message is accepted before the run takes it (its receive stays open).
    let taking = null;
    const take = () => {
        node.state = "completed";
        current = runRow({ status: "completed", terminalOutcome: "succeeded", terminalNodeId: "done", finishedAt: new Date() });
    };
    const store = {
        listRuns: async () => [current],
        readTestFixtures: async () => JSON.parse(canonicalJson(parseTestFixtures(fixtures, { receive: true }))),
        readRun: async () => current,
        readDefinition: async () => ({ state: "draft", parentSessionId: "chat" }),
        readRevisionIr: async () => compiled.ir,
        listOpenInterceptions: async () => ({ rows: [] }),
        listOpenNodeExecutions: async () => {
            if (taking !== null && --taking <= 0) { taking = null; take(); }
            return { rows: current.status === "running" && node.state === "pending" ? [node] : [] };
        },
        acceptInput: async input => {
            did.accepted.push(input);
            if (lag > 0) taking = lag;
            else take();
            return { receipt: { claimedBy: { nodeExecutionId: "nx-await", stateId: "await_event" } }, replayed: false, run: { ...current, status: "running" } };
        },
        advanceTestClock: async input => {
            did.advanced.push(input);
            current = runRow({ status: "completed", terminalOutcome: "succeeded", terminalNodeId: "done", finishedAt: new Date() });
            throw new Error("the advance is the store's; stop here");
        },
        recordRunCancelRequest: async input => {
            did.cancelled.push(input.reason);
            current = runRow({ status: "cancelled", finishedAt: new Date(), terminalError: { code: "cancelled", message: input.reason } });
            throw new Error("the cancel is the store's; stop here");
        },
        listNodeExecutions: async () => [node],
        listInterceptions: async () => [],
    };
    const owner = { provider: "test", subject: "ada" };
    const catalog = {
        getSession: async id => id === "bench-1" ? { sessionId: id, sessionKind: "workflow", parentSessionId: "chat", deletedAt: null, isSystem: false, owner, identityMode: "default", identityId: "default", identityBinding: "ambient" }
            : { sessionId: id, sessionKind: "agent", parentSessionId: null, deletedAt: null, isSystem: false, owner, identityMode: "default", identityId: "default", identityBinding: "ambient" },
    };
    const duroxideClient = { enqueueEvent: async (...args) => { did.woken.push(args); } };
    const report = await waitSessionWorkflowTest({ store, catalog, duroxideClient, requests: true },
        { testId: "bench-1", definitionId: "def-1", name: "watch", revision: 1 },
        { actor: { kind: "agent", sessionId: "chat" }, pollMs: 1, graceMs, waitMs: 2_000, sleep: async () => {} });
    return { did, report };
}

test("G1: a receive fixture is given as a real message (the run's input path), from its sender, before the clock moves", async () => {
    const message = { buildId: 7, state: "succeeded" };
    const { did, report } = await receiveTest([{ operation: "receive", state: "await_event", response: ok("success", message) }], { wait: true });
    assert.equal(did.accepted.length, 1);
    const [input] = did.accepted;
    assert.deepEqual({ workflowSessionId: input.workflowSessionId, runId: input.runId, senderSessionId: input.senderSessionId, operationId: input.operationId,
        contract: input.contract, correlationText: input.correlationText, payloadText: input.payloadText },
    { workflowSessionId: "bench-1", runId: "run-1", senderSessionId: "chat", operationId: "test-receive:nx-await", contract: "BuildEvent@1",
        correlationText: '{"buildId":7}', payloadText: canonicalJson(message) });
    assert.deepEqual(did.advanced, [], "its deadline is not reached first");
    assert.deepEqual(did.cancelled, []);
    assert.equal(did.woken.length, 1, "the run's controller is woken as for any message");
    assert.equal(report.status, "passed");
    // From the receive's own sender (`from`), not the session, when it names one.
    const named = await receiveTest([{ operation: "receive", state: "await_event", response: ok("success", message) }], { from: "reporter-1" });
    assert.equal(named.did.accepted[0].senderSessionId, "reporter-1");
});

test("G1: a receive given its message keeps its clock until the run takes it; past the answer grace it is open as any receive", async () => {
    const fixtures = [{ operation: "receive", state: "await_event", response: ok("success", { buildId: 7, state: "succeeded" }) }];
    // The run takes the message only on the 5th look: its 300-second deadline must not be moved to first.
    const slow = await receiveTest(fixtures, { wait: true, lag: 5 });
    assert.equal(slow.did.accepted.length, 1, "given once, though the receive stays open for a while");
    assert.deepEqual(slow.did.advanced, [], "no clock move while the given message waits to be taken");
    assert.equal(slow.report.status, "passed");
    // Negative control: a message the run never takes holds the clock only for the grace; then the deadline path goes on.
    const never = await receiveTest(fixtures, { wait: true, lag: Number.POSITIVE_INFINITY, graceMs: 0 });
    assert.equal(never.did.accepted.length, 1, "still given only once");
    assert.equal(never.did.advanced.length, 1);
});

test("G1 negative controls: no receive fixture moves the clock (deadline) or fails TEST_STUCK naming the fixture to add (no deadline)", async () => {
    const timed = await receiveTest([], { wait: true });
    assert.deepEqual(timed.did.accepted, []);
    assert.equal(timed.did.advanced.length, 1, "today's deadline path");
    const stuck = await receiveTest([]);
    assert.deepEqual(stuck.did.accepted, []);
    assert.equal(stuck.did.cancelled.length, 1);
    assert.match(stuck.did.cancelled[0], /^TEST_STUCK: no prepared answer for the receive step await_event\. A receive step's message is a fixture /);
    assert.equal(stuck.report.status, "failed");
    assert.equal(stuck.report.unanswered.call, "receive step await_event");
    assert.deepEqual(stuck.report.unanswered.fixture, { operation: "receive", state: "await_event",
        response: { kind: "success", value: "<the message, as its contract's schema says>" } });
    assert.deepEqual(stuck.report.firstError.step, "await_event");
    assert.match(stuck.report.message, /failed: no prepared answer for the receive step await_event\. Add a fixture for it/);
});

test("G1 + G2: a receive fixture for another visit is not given; the visit's own one is", async () => {
    const fixtures = [{ operation: "receive", state: "await_event", visit: 1, response: ok("success", { buildId: 7, state: "running" }) }];
    const other = await receiveTest(fixtures, { ordinal: 2 });
    assert.deepEqual(other.did.accepted, []);
    assert.deepEqual(other.report.unanswered.fixture.visit, 2, "the skeleton names the visit it needs");
    const own = await receiveTest([...fixtures, { operation: "receive", state: "await_event", visit: 2, response: ok("success", { buildId: 7, state: "done" }) }],
        { ordinal: 2 });
    assert.equal(own.did.accepted[0].payloadText, canonicalJson({ buildId: 7, state: "done" }));
});

test("G1: a message its contract refuses fails the test at once (TEST_ANSWER_REFUSED), naming the receive and why", async () => {
    const { did, report } = await receiveTest([{ operation: "receive", state: "await_event", response: ok("success", { buildId: "seven" }) }]);
    assert.deepEqual(did.accepted, [], "refused before it is stored");
    assert.equal(did.cancelled.length, 1);
    assert.match(did.cancelled[0], /^TEST_ANSWER_REFUSED: the prepared answer for the receive step await_event was refused: The payload does not match contract BuildEvent@1\./);
    assert.equal(report.status, "failed");
    assert.equal(report.refused.call, "receive step await_event");
    assert.equal(report.unanswered, null);
    assert.equal(report.firstError.step, "await_event");
    assert.match(report.message, / Fix that fixture and test again\.$/);
});

// ─── G3, G4, G5: the report ───

const visitRow = (nodeId, ordinal, extra = {}) => ({ nodeExecutionId: `nx-${nodeId}-${ordinal}`, nodeId, ordinal, scopeId: "root", nodeType: "script",
    state: "completed", winner: "effect", output: null, error: null, outcome: null, resultKind: null, predecessorId: null, arrivalRoute: null,
    input: null, inputSha256: sha("null"), ...extra });
const runOf = extra => ({ runId: "run-1", workflowSessionId: "bench-1", revision: 1, irSha256: "ir", status: "completed", terminalOutcome: "succeeded",
    terminalNodeId: "done", terminalError: null, stop: null, virtualNow: new Date(Date.parse(WORKFLOW_TEST_EPOCH)), createdAt: new Date(),
    finishedAt: new Date(), ...extra });
const BENCH = { testId: "bench-1", definitionId: "def-1", name: "watch", revision: 1 };
const reportHost = (nodes, interceptions, extra = {}) => ({ store: { listNodeExecutions: async () => nodes, listInterceptions: async () => interceptions,
    readRevisionIr: async () => { throw new Error("no revision here"); }, ...extra.store }, ...(extra.catalog ? { catalog: extra.catalog } : {}) });
const binding = tools => ({ policy: WORKFLOW_TOOL_POLICY, parentSessionId: "chat", owner: { provider: "test", subject: "ada" }, config: {},
    capabilities: { selections: [] }, tools: tools.map(name => ({ name, schemaHash: "h" })), sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "f" });

test("G3: the report lists the answered calls of tools the session lacks (its grant on the bench); none when it has them all", async () => {
    const nodes = [visitRow("poll", 1, { outcome: "ok", resultKind: "business" }), visitRow("done", 1, { nodeType: "terminal", outcome: "succeeded", resultKind: "business" })];
    const calls = ["read_build", "post_status", "post_status"].map((tool, index) => ({ interceptionId: `i-${index}`, nodeExecutionId: "nx-poll-1",
        operation: "tool.call", tool, arguments: {}, state: "responded", response: { disposition: "fixture" } }));
    const withGrant = tools => definitionTestReport(reportHost(nodes, calls, { catalog: { getSessionCreationConfig: async id => {
        assert.equal(id, "bench-1");
        return tools === null ? {} : { workflowToolBinding: binding(tools) };
    } } }), BENCH, runOf());
    const lacking = await withGrant(["read_build"]);
    assert.equal(lacking.status, "passed", "a test of a tool the session lacks still passes");
    assert.deepEqual(lacking.needsToolAtRunTime, [{ call: "tool call post_status in step poll", tool: "post_status" }]);
    assert.match(lacking.message, /passed: it ended at done \(succeeded\)\. Its scripts call tools this session does not have \(post_status\): the test answered them, but a run of this revision needs them\.$/);
    // Negative controls: a grant with both lists none; no grant at all lists every tool called (a grant that cannot be read: RLR-F5).
    assert.deepEqual((await withGrant(["read_build", "post_status"])).needsToolAtRunTime, []);
    assert.deepEqual((await withGrant(null)).needsToolAtRunTime.map(item => item.tool), ["read_build", "post_status"]);
});

test("RLR-F5: a grant the report cannot read or check is said so (needsToolAtRunTime null, toolsUnchecked), never the plain pass words", async () => {
    const nodes = [visitRow("poll", 1, { outcome: "ok", resultKind: "business" }), visitRow("done", 1, { nodeType: "terminal", outcome: "succeeded", resultKind: "business" })];
    const calls = ["read_build", "post_status", "post_status"].map((tool, index) => ({ interceptionId: `i-${index}`, nodeExecutionId: "nx-poll-1",
        operation: "tool.call", tool, arguments: {}, state: "responded", response: { disposition: "fixture" } }));
    const report = (catalog, interceptions = calls) => definitionTestReport(reportHost(nodes, interceptions, catalog ? { catalog } : {}), BENCH, runOf());
    const withGrant = tools => ({ getSessionCreationConfig: async () => ({ workflowToolBinding: binding(tools) }) });
    // Controls: fully granted (checked, nothing missing, the plain pass words) and a missing tool (named).
    const granted = await report(withGrant(["read_build", "post_status"]));
    const plain = "The test of watch revision 1 passed: it ended at done (succeeded).";
    assert.deepEqual(granted.needsToolAtRunTime, []);
    assert.equal(granted.message, plain);
    const lacking = await report(withGrant(["read_build"]));
    assert.deepEqual(lacking.needsToolAtRunTime, [{ call: "tool call post_status in step poll", tool: "post_status" }]);
    for (const [what, catalog, reason] of [
        ["an invalid stored grant", { getSessionCreationConfig: async () => ({ workflowToolBinding: { policy: "?" } }) }, "the session's tool grant, as the test keeps it, is not valid"],
        ["a grant read that fails", { getSessionCreationConfig: async () => { throw new Error("connection reset by 10.0.0.7"); } }, "the session's tool grant could not be read"],
        ["a bench with no settings", { getSessionCreationConfig: async () => null }, "the session's tool grant could not be read"],
        ["a host that cannot read grants", null, "this host cannot read the session's tool grant"],
    ]) {
        const unchecked = await report(catalog);
        assert.equal(unchecked.status, "passed", `${what}: the run still ended as expected`);
        assert.notEqual(unchecked.message, granted.message, `${what}: never the fully granted test's words`);
        assert.notDeepEqual(unchecked.needsToolAtRunTime, granted.needsToolAtRunTime, `${what}: never the fully granted test's empty list`);
        assert.equal(unchecked.needsToolAtRunTime, null, `${what}: unknown, not an empty list`);
        assert.deepEqual(unchecked.toolsUnchecked, { reason, tools: ["read_build", "post_status"] }, what);
        assert.equal(unchecked.message, `${plain} It could not check whether this session has the tools its scripts call (read_build, post_status): ${reason}. `
            + "The test answered those calls, but a run of this revision needs each of them; read this test again with workflow_definition "
            + "operation test and test_id bench-1 to check them.", what);
    }
    assert.deepEqual([granted.toolsUnchecked, lacking.toolsUnchecked], [null, null], "checked: nothing unchecked");
    // No tool call: nothing to check (the grant is not read), and nothing is said.
    const none = await report({ getSessionCreationConfig: async () => { throw new Error("not read"); } }, []);
    assert.deepEqual([none.needsToolAtRunTime, none.toolsUnchecked, none.message], [[], null, plain]);
});

const ENDS_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: ends, version: "1.0.0" }
initial: check
states:
  check:
    type: script
    outcomes: [good, bad]
    source: |
      await setResult("bad", null);
    transition: { next: { good: done, bad: rejected, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  rejected: { type: terminal, outcome: blocked }
  failed: { type: terminal, outcome: failed }
`;

test("G4: expect names a terminal state of the revision or an outcome; anything else is refused with what it may name", () => {
    const { ir } = compileWorkflow(ENDS_YAML);
    assert.deepEqual(parseDefinitionTestExpect("rejected", ir), { state: "rejected" });
    assert.deepEqual(parseDefinitionTestExpect("failed", ir), { state: "failed" }, "a terminal state's id wins over the outcome of that name");
    assert.deepEqual(parseDefinitionTestExpect("blocked", ir), { outcome: "blocked" });
    assert.equal(parseDefinitionTestExpect(undefined, ir), null);
    for (const value of ["check", "nowhere", "", 7, "x".repeat(65)]) {
        assert.throws(() => parseDefinitionTestExpect(value, ir), error => error.code === "WORKFLOW_COMMAND_INVALID"
            && /a terminal state \(done, rejected, failed\) or an outcome \(succeeded, blocked, failed, cancelled\)\. Nothing was tested\.$/.test(error.message),
        String(value));
    }
});

test("G4: pass is the expected end (that state or outcome) with nothing unanswered or refused; without expect, outcome succeeded", async () => {
    const nodes = [visitRow("check", 1, { outcome: "bad", resultKind: "business" }), visitRow("rejected", 1, { nodeType: "terminal", outcome: "blocked", resultKind: "business" })];
    const blocked = runOf({ terminalOutcome: "blocked", terminalNodeId: "rejected" });
    const report = expect => definitionTestReport(reportHost(nodes, []), { ...BENCH, expect }, blocked);
    const asState = await report({ state: "rejected" });
    assert.equal(asState.status, "passed");
    assert.deepEqual(asState.expect, { state: "rejected" });
    assert.equal(asState.message, "The test of watch revision 1 passed: it ended at rejected (blocked), as expected.");
    assert.equal((await report({ outcome: "blocked" })).status, "passed");
    // Negative controls: another state or outcome, and no expect at all (succeeded), fail.
    const elsewhere = await report({ state: "done" });
    assert.equal(elsewhere.status, "failed");
    assert.equal(elsewhere.message, "The test of watch revision 1 failed: it ended completed (blocked) at rejected, not at the expected state done.");
    assert.equal((await report({ outcome: "failed" })).status, "failed");
    assert.equal((await report(null)).status, "failed");
    assert.equal((await report(undefined)).expect, null);
    // An unanswered call fails it, even at the expected end (here: a cancelled outcome is not a cancel by the test).
    const waiting = [{ interceptionId: "i-1", nodeExecutionId: "nx-check-1", operation: "tool.call", tool: "x", arguments: {}, state: "awaiting_parent", response: null }];
    const cancelled = await definitionTestReport(reportHost([visitRow("check", 1, { state: "pending" })], waiting), { ...BENCH, expect: { outcome: "cancelled" } },
        runOf({ status: "cancelled", terminalOutcome: null, terminalNodeId: null, terminalError: { code: "cancelled", message: "TEST_UNANSWERED: no prepared answer for the tool call x in step check." } }));
    assert.equal(cancelled.status, "failed");
});

test("G4: the tool declares expect (bounded); a bad expect is refused before anything is read; the bench keeps it", async () => {
    const spec = workflowDefinitionToolSpec();
    assert.equal(spec.parameters.properties.expect.type, "string");
    assert.equal(spec.parameters.properties.expect.maxLength, 64);
    const host = { store: untouchable("store"), catalog: untouchable("catalog"), duroxideClient: untouchable("duroxide"), requests: true };
    for (const expect of [7, "", "x".repeat(65), { state: "done" }]) {
        const refused = JSON.parse(await workflowDefinitionFromTool({ operation: "test", name: "watch", expect }, { callerSessionId: "chat", host,
            toolCallId: "c", owner: null, binding: async () => null }));
        assert.equal(refused.error.code, "WORKFLOW_COMMAND_INVALID", JSON.stringify(expect));
        assert.match(refused.error.message, /^expect must be a terminal state id or an outcome/);
    }
    // The bench's creation config keeps it; definitionTestBench reads it (and none when it has none).
    const catalog = config => ({ getSession: async id => ({ sessionId: id, parentSessionId: "chat", deletedAt: null, serviceKind: WORKFLOW_TEST_BENCH_KIND }),
        getSessionCreationConfig: async () => config });
    const store = { sessionDefinitions: { readDefinition: async () => ({ name: "watch" }) } };
    assert.deepEqual((await definitionTestBench({ catalog: catalog({ agentTest: { definitionId: "def-1", revision: 1, expect: { state: "rejected" } } }), store }, "chat", "b"))
        .expect, { state: "rejected" });
    assert.equal((await definitionTestBench({ catalog: catalog({ agentTest: { definitionId: "def-1", revision: 1 } }), store }, "chat", "b")).expect, null);
});

test("a new definition test drops the live checkout, while a replay keeps the pre-upgrade binding byte-for-byte", () => {
    const binding = {
        policy: WORKFLOW_TOOL_POLICY, parentSessionId: "chat", owner: { provider: "test", subject: "a" },
        config: { workspace: { schema: 1, root: "repos", folder: "live" }, workspaceDefaults: null, workingDirectory: "/live" },
        capabilities: { revision: 0, selections: [] }, tools: [], sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "fixture",
    };
    const isolated = definitionTestBinding(binding, null);
    assert.equal(isolated.config.workspace, undefined);
    assert.equal(isolated.config.workspaceDefaults, null);
    assert.equal(isolated.config.workingDirectory, undefined);
    assert.deepEqual(definitionTestBinding(binding, { workflowToolBinding: binding }), binding);
});

test("RLR-F6: a test bench's expect (and revision) is part of its creation: a replay with another is WORKFLOW_EXISTS before anything is stored", async () => {
    // A catalog that keeps the claim's creation config (as JSONB does), and a store that counts what reaches it.
    let claimed = null;
    const reached = [];
    const host = { requests: true, scripts: true,
        catalog: {
            createWorkflowSession: async (_id, options) => {
                if (claimed) return { created: false };
                claimed = JSON.parse(JSON.stringify(options.creationConfig));
                return { created: true };
            },
            getSession: async id => ({ sessionId: id, sessionKind: "workflow", parentSessionId: "chat", deletedAt: null, owner: null }),
            getSessionCreationConfig: async () => claimed,
            getSessionIdentity: async () => null,
        },
        store: { readDefinition: async () => null,
            createDefinition: async input => { reached.push(input.operationId); return { receipt: { run: null }, replayed: reached.length > 1 }; } },
    };
    const create = (expect, revision = 1) => createWorkflow(host, { workflowSessionId: "bench-1", parentSessionId: "chat", yaml: ENDS_YAML,
        actor: { kind: "agent", sessionId: "chat" }, operationId: "test-bench:op-1", publish: false, notifyParent: false,
        testBench: { definitionId: "def-1", revision, ...(expect ? { expect } : {}) } });
    await create({ state: "rejected" });
    assert.deepEqual(claimed.agentTest, { definitionId: "def-1", revision: 1, expect: { state: "rejected" } });
    assert.deepEqual(reached, ["test-bench:op-1"]);
    for (const [what, expect, revision] of [["another state", { state: "done" }], ["an outcome", { outcome: "blocked" }], ["none (the default)", null],
        ["another revision", { state: "rejected" }, 2]]) {
        const error = await create(expect, revision).then(() => null, refused => refused);
        assert.equal(error?.code, "WORKFLOW_EXISTS", what);
        assert.match(error.message, /^Test bench-1 was started by a different request \(another revision or expect\) under this operation; nothing was tested\./);
    }
    assert.deepEqual(reached, ["test-bench:op-1"], "nothing reached the store for a changed request");
    assert.deepEqual(claimed.agentTest.expect, { state: "rejected" }, "the stored test is unchanged");
    // The same expect: the same request (the store answers it from what it made).
    await create({ state: "rejected" });
    assert.equal(reached.length, 2);
    // The default (no expect: outcome succeeded) is its own identity: none again is the same; outcome succeeded is not.
    claimed = null;
    reached.length = 0;
    await create(null);
    assert.equal(Object.hasOwn(claimed.agentTest, "expect"), false);
    await create(null);
    assert.equal((await create({ outcome: "succeeded" }).then(() => null, refused => refused))?.code, "WORKFLOW_EXISTS");
    assert.equal(reached.length, 2);
});

const BRANCHES_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: views, version: "1.0.0" }
initial: views
states:
  views:
    type: parallel
    branches:
      quick: { initial: q, states: { q: { type: wait, seconds: 1, transition: { next: { elapsed: q_done } } }, q_done: { type: terminal, outcome: succeeded } } }
      careful: { initial: c, states: { c: { type: wait, seconds: 1, transition: { next: { elapsed: c_done } } }, c_done: { type: terminal, outcome: succeeded } } }
    transition: { next: { joined: items, blocked: done } }
  items:
    type: parallel
    forEach: [1, 2]
    body: { initial: i, states: { i: { type: wait, seconds: 1, transition: { next: { elapsed: i_done } } }, i_done: { type: terminal, outcome: succeeded } } }
    transition: { next: { joined: judge, blocked: done } }
  judge:
    type: agent
    invoke: { prompt: "Judge it." }
    outcomes: [again, finish]
    timeoutSeconds: 600
    transition: { next: { again: judge, finish: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;

test("G5: each step says the step and route it came by, its branch (a named branch, or item N of a For each) and its input", async () => {
    const compiled = compileWorkflow(BRANCHES_YAML);
    assert.equal(compiled.valid, true, JSON.stringify(compiled.diagnostics));
    const fork = "nx-aa11", items = "nx-bb22";
    const nodes = [
        visitRow("views", 1, { nodeExecutionId: fork, nodeType: "parallel", outcome: "joined", resultKind: "business" }),
        visitRow("q", 1, { scopeId: `${fork}#0`, nodeType: "wait", predecessorId: fork, input: { text: "a".repeat(400) } }),
        visitRow("c", 1, { scopeId: `${fork}#1`, nodeType: "wait", predecessorId: fork }),
        visitRow("items", 1, { nodeExecutionId: items, nodeType: "parallel", predecessorId: fork, arrivalRoute: "joined" }),
        visitRow("i", 1, { scopeId: `${items}#1`, nodeType: "wait", predecessorId: items, input: 2 }),
        visitRow("judge", 1, { nodeType: "agent", predecessorId: items, arrivalRoute: "joined", outcome: "again", resultKind: "business" }),
        visitRow("judge", 2, { nodeType: "agent", predecessorId: "nx-judge-1", arrivalRoute: "again" }),
    ];
    const report = await definitionTestReport({ store: { listNodeExecutions: async () => nodes, listInterceptions: async () => [],
        readRevisionIr: async () => compiled.ir } }, BENCH, runOf({ status: "running", finishedAt: null }));
    const step = (id, visit = 1) => report.path.find(item => item.step === id && item.visit === visit);
    assert.equal(Object.hasOwn(step("views"), "enteredBy"), false, "the first step came from nowhere");
    assert.equal(Object.hasOwn(step("views"), "branch"), false);
    assert.deepEqual([step("q").branch, step("c").branch, step("i").branch], ["quick", "careful", "item 2"]);
    assert.deepEqual(step("items").enteredBy, { step: "views", route: "joined" });
    assert.deepEqual(step("judge", 2).enteredBy, { step: "judge", route: "again" });
    assert.equal(step("i").input, "2");
    assert.ok(step("q").input.length === 161 && step("q").input.startsWith('{"text":"aaa') && step("q").input.endsWith("…"), step("q").input);
    assert.equal(Object.hasOwn(step("c"), "input"), false, "no input, no preview");
    // Without the revision (it cannot be read), a branch is still named by its index.
    const blind = await definitionTestReport(reportHost(nodes, []), BENCH, runOf({ status: "running", finishedAt: null }));
    assert.deepEqual(blind.path.filter(item => item.branch).map(item => item.branch), ["item 1", "item 2", "item 2"]);
});

test("G5: an unanswered call's fixture skeleton is exact: parsed and matched, it answers that call (and that visit only)", async () => {
    const compiled = compileWorkflow(BRANCHES_YAML);
    const input = { round: 2, notes: ["x"] };
    const judge = visitRow("judge", 2, { nodeType: "agent", state: "pending", input, inputSha256: sha(canonicalJson(input)) });
    const waiting = [{ interceptionId: "i-1", nodeExecutionId: judge.nodeExecutionId, operation: "agent", tool: null, arguments: null, state: "awaiting_parent", response: null }];
    const report = await definitionTestReport({ store: { listNodeExecutions: async () => [judge], listInterceptions: async () => waiting,
        readRevisionIr: async () => compiled.ir } }, BENCH,
    runOf({ status: "cancelled", terminalOutcome: null, terminalNodeId: null, terminalError: { code: "cancelled", message: "TEST_UNANSWERED: no prepared answer for the agent step judge. x" } }));
    const skeleton = report.unanswered.fixture;
    assert.deepEqual(skeleton, { operation: "agent", state: "judge", arguments: input, visit: 2,
        response: { kind: "success", value: { outcome: "<one of: again, finish>", output: "<its output, as its outputSchema says>" } } });
    const [parsed] = parseTestFixtures([skeleton]);
    const effect = visit => ({ operation: "agent", tool: null, state: "judge", argumentsSha256: judge.inputSha256, visit });
    assert.equal(matchTestFixture([parsed], effect(2)), parsed, "it answers the call it was made for");
    assert.equal(matchTestFixture([parsed], effect(1)), null, "and not another visit");
    // A tool call's skeleton carries the call's arguments (its script's visit only past the first); a large input is left out.
    assert.deepEqual(definitionTestFixtureSkeleton({ operation: "tool.call", tool: "read_build", arguments: { id: 1 } }, { nodeId: "poll", ordinal: 1, input: null }),
        { operation: "tool.call", tool: "read_build", arguments: { id: 1 }, response: { kind: "success", value: "<what the tool returns>" } });
    assert.equal(Object.hasOwn(definitionTestFixtureSkeleton({ operation: "send" }, { nodeId: "s", ordinal: 1, input: { big: "y".repeat(3_000) } }), "arguments"), false);
    assert.deepEqual(definitionTestFixtureSkeleton({ operation: "request" }, { nodeId: "ask", ordinal: 3, input: null }).response.value,
        { response: "<the answer, as its contract's response schema says>" });
});

test("a Decision call's fixture skeleton is an answer the parser takes; noul carries only noul, as the live service sends it", () => {
    const questions = {
        choice: { type: "choice", instructions: "Which team?", criteria: { engineering: "Bugs", billing: "Invoices" } },
        noul: { type: "noul", instructions: "Does it need production access?" },
        score: { type: "score", instructions: "How severe?", criteria: ["Minor", "Major", "Critical"] },
    };
    const values = {};
    for (const [type, question] of Object.entries(questions)) {
        const skeleton = definitionTestFixtureSkeleton({ operation: "decision" }, { nodeId: "decide", ordinal: 1, input: null },
            { type: "decision", question });
        values[type] = skeleton.response.value;
        assert.equal(normalizeDecisionResponse(question, values[type]).answer.questionType, type, type);
    }
    assert.deepEqual(values.noul, { answers: { decision: { type: "noul", noul: 1 } } });
});

// ─── What the session reads: the tool, the guidance, the skills, the service's words ───

// As the skill loader reads it (skills.ts: a Windows checkout's CRLF line ends are LF).
const skillText = name => fs.readFileSync(new URL(`../../plugins/workflow/skills/${name}/SKILL.md`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const flat = text => text.replace(/\s+/g, " ");

test("the test's fixtures declaration names the load_skill call; the guidance says expect and receive fixtures, within its budget", () => {
    const fixtures = workflowDefinitionToolSpec({ tests: true }).parameters.properties.fixtures.description;
    assert.match(fixtures, /call load_skill with name workflow-tools/);
    assert.doesNotMatch(fixtures, /load_skill workflow-tools/, "never the bare `load_skill workflow-tools`");
    const sentence = "A test's `expect` names its end; receive fixtures give its messages.";
    assert.ok(WORKFLOW_SESSION_GUIDANCE.includes(sentence));
    const usual = workflowSessionGuidance(false, { scripts: true, clockWaits: true, requests: true });
    assert.ok(usual.includes(sentence) && usual.length <= 2560, `${usual.length}`);
    assert.ok(WORKFLOW_SESSION_GUIDANCE.length <= 2410, `${WORKFLOW_SESSION_GUIDANCE.length}`);
    // G-4: every turn runs a test (a frozen 1.0.82 turn's host too), so the test line stays; inside a Workflow, where no
    // definition is written, it gives way with the definition paragraphs.
    assert.ok(workflowSessionGuidance(false, { requests: false }).includes(sentence));
    assert.ok(!workflowSessionGuidance(false, { insideWorkflow: true }).includes(sentence));
});

test("the skills teach receive and visit fixtures, expect, the report's fields and tools a run needs, within their budgets", () => {
    const tools = skillText("workflow-tools");
    const testArgs = tools.match(/^\| `test` \|([^|\n]+)\|/m)?.[1];
    assert.ok(testArgs, "workflow-tools: test argument row");
    for (const name of ["fixtures", "expect?", "test_id?"]) {
        assert.ok(testArgs.includes(`\`${name}\``), `workflow-tools: test argument ${name}`);
    }

    const testing = tools.match(/^### Test a revision\n([\s\S]*?)(?=^## )/m)?.[1];
    assert.ok(testing, "workflow-tools: testing section");
    const operations = fixtureOperationList(testing);
    for (const operation of [...WORKFLOW_TEST_OPERATIONS, "receive"]) {
        assert.ok(operations.includes(`\`${operation}\``), `workflow-tools: operation list omits ${operation}`);
    }
    const prose = flat(testing);
    const expectedEnd = prose.match(/`expect`[^.]*\bterminal state\b[^.]*\boutcome\b[^.]*/)?.[0];
    assert.ok(expectedEnd, "workflow-tools: expect names a terminal state or outcome");
    for (const outcome of ["succeeded", "blocked", "failed", "cancelled"]) {
        assert.ok(expectedEnd.includes(`\`${outcome}\``), `workflow-tools: expect omits ${outcome}`);
    }
    assert.match(expectedEnd, /\bdefault(?: outcome)? `succeeded`/);

    for (const [rule, pattern] of [
        ["nth branch/item visit", /`visit:\s*n`[^.]*\bn-th visit\b[^.]*\bbranch\b[^.]*\bitem\b/],
        ["receive message value, no arguments", /`receive`:[^.]*\bmessage\b[^.]*`(?:response\.)?value`[^.]*\b(?:no|not|without) `arguments`/],
        ["missing tool needed in a live run", /`needsToolAtRunTime`[^.]*\blive run\b[^.]*\bneeds\b/],
        ["control tools refused", /\bControl tools\b[^.]*`spawn_agent`[^.]*\balways refused\b/],
        ["entry step and route", /`enteredBy`[^;]*\bstep\b[^;]*\broute\b/],
        ["branch or item", /`branch`[^;]*\bnamed branch\b[^;]*`item N`/],
        ["input preview", /`input`\s*:\s*(?:a )?preview\b/],
        ["fill in the unanswered fixture", /`unanswered`[^.]*\badd\b[^.]*`fixture`[^.]*\breplac(?:e|ing)\b[^.]*`<\.\.\.>`/],
    ]) assert.match(prose, pattern, `workflow-tools: ${rule}`);

    const yaml = testing.match(/```yaml\n([\s\S]*?)\n```/)?.[1];
    assert.ok(yaml, "workflow-tools: fixture examples");
    assert.deepEqual(parseYaml(yaml).find(fixture => fixture.operation === "receive"), {
        operation: "receive", state: "await_event", visit: 2, response: ok("success", { buildId: 7, state: "succeeded" }),
    });

    const patterns = flat(skillText("workflow-patterns"));
    for (const phrase of ["## Testing these patterns", "`{ operation: agent, state: quick_summary, ... }`",
        "`{ operation: receive, state: <id>, visit?, response: { kind: success, value: <message> } }`"]) {
        assert.ok(patterns.includes(phrase), `workflow-patterns: ${phrase}`);
    }
    assert.match(patterns, /`visit`[^.]*\bper item\b/);
    assert.match(patterns, /`visit:\s*n`[^.]*\bn-th round\b/);

    const authoring = flat(skillText("workflow-authoring"));
    const instruction = authoring.match(/\bTest only\b[^;]*\basks\b[^;]*/)?.[0];
    assert.ok(instruction, "workflow-authoring: test only on request");
    for (const name of ["test", "inputs", "fixtures", "expect"]) {
        assert.ok(instruction.includes(`\`${name}\``), `workflow-authoring: test instruction omits ${name}`);
    }
    assert.match(instruction, /`expect`[^;]*\bend\b/);
    assert.ok(authoring.includes("`{ operation: receive, state: await_event, response: { kind: success, value: { buildId: 7, state: succeeded } } }`, `expect: done`"),
        "workflow-authoring: receive fixture and expected end example");

    for (const [name, max] of [["workflow-tools", 20 * 1024], ["workflow-authoring", 20 * 1024], ["workflow-patterns", 8 * 1024]]) {
        assert.ok(Buffer.byteLength(skillText(name), "utf8") <= max, `${name}: ${Buffer.byteLength(skillText(name), "utf8")}`);
    }
});

test("the service's refusals say Workflow, in one word", async () => {
    const none = { store: { readDefinition: async () => null }, catalog: untouchable("catalog"), duroxideClient: untouchable("duroxide") };
    await assert.rejects(previewWorkflowAgentVersions(none, "wf-1"), error => error.code === "WORKFLOW_NOT_FOUND" && error.message === "No Workflow wf-1.");
    await assert.rejects(sendTypedWorkflowInput(none, { workflowSessionId: "wf-1", senderSessionId: "chat", contract: "X@1", payload: {}, operationId: "op-1" }),
        error => error.code === "WORKFLOW_NOT_FOUND" && error.message === "Session wf-1 is not a durable Workflow.");
    const built = fs.readFileSync(new URL("../../dist/workflow/service.js", import.meta.url), "utf8");
    assert.ok(built.includes("already exists and is not this parent's Workflow; nothing was changed."));
    assert.ok(built.includes('"This session catalog cannot create Workflows."'));
    for (const old of ["parent's workflow", "No workflow", "is not a version", "cannot create workflows"]) {
        assert.ok(!built.includes(old), old);
    }
});
