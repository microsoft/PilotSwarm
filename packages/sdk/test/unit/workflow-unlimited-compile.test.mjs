import test from "node:test";
import assert from "node:assert/strict";
import {
    compileWorkflow,
    parseWorkflowIr,
    STATE_MAX_VISITS,
    UNLIMITED_ALLOWED_NODE_TYPES,
    WORKFLOW_DEFAULT_MAX_NODE_EXECUTIONS,
    WORKFLOW_MAX_NODE_EXECUTIONS,
    WORKFLOW_UNLIMITED_NODE_EXECUTIONS,
} from "../../dist/workflow/compiler.js";

const ALL_ALLOWED_YAML = (limitsLine = "limits: { maxNodeExecutions: unlimited }") => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata:
  name: unlimited-allowed-all
  version: "1.0.0"
${limitsLine}
contracts:
  Heartbeat@1:
    schema: { type: object, properties: { tick: { type: integer } } }
  StopSignal@1:
    schema: { type: object, properties: { reason: { type: string } } }
initial: sleep
states:
  sleep:
    type: wait
    seconds: 10
    transition: { next: { elapsed: check, failure: failed } }
  check:
    type: script
    outcomes: [continue, stop]
    source: "await setResult('continue', { tick: 1 });"
    transition: { next: { continue: judge, stop: retire, failure: failed } }
  judge:
    type: decision
    question:
      type: noul
      instructions: "Should we emit a heartbeat?"
    transition: { next: { yes: notify, no: listen, failure: failed } }
  notify:
    type: messaging
    mode: send
    recipient: { parent: true }
    contract: Heartbeat@1
    input: { tick: 1 }
    transition: { next: { sent: listen, failure: failed } }
  listen:
    type: messaging
    mode: receive
    contract: StopSignal@1
    wait: { seconds: 5 }
    transition: { next: { received: retire, elapsed: sleep, failure: failed } }
  retire: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;

const DISALLOWED_CASES = [
    {
        name: "parallel",
        expectedKind: "parallel",
        expectedPath: "states.fanout.type",
        yaml: limits => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: disallow-parallel, version: "1.0.0" }
${limits}
initial: fanout
states:
  fanout:
    type: parallel
    forEach: [1, 2]
    body:
      initial: work
      states:
        work:
          type: script
          outcomes: [ok]
          source: "await setResult('ok', {});"
          transition: { next: { ok: bdone, failure: bfail } }
        bdone: { type: terminal, outcome: succeeded }
        bfail: { type: terminal, outcome: failed }
    transition: { next: { joined: done, blocked: failed, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`,
    },
    {
        name: "agent",
        expectedKind: "agent",
        expectedPath: "states.think.type",
        yaml: limits => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: disallow-agent, version: "1.0.0" }
${limits}
initial: think
states:
  think:
    type: agent
    invoke: { prompt: "Summarize." }
    outcomes: [ok]
    timeoutSeconds: 60
    transition: { next: { ok: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`,
    },
    {
        name: "spawn",
        expectedKind: "spawn",
        expectedPath: "states.child.type",
        yaml: limits => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: disallow-spawn, version: "1.0.0" }
${limits}
initial: child
states:
  child:
    type: spawn
    definition: child-wf
    transition: { next: { started: done, budget_exceeded: failed, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`,
    },
    {
        name: "approval",
        expectedKind: "approval",
        expectedPath: "states.consent.type",
        yaml: limits => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: disallow-approval, version: "1.0.0" }
${limits}
initial: consent
states:
  consent:
    type: approval
    question: "Proceed?"
    timeoutSeconds: 3600
    transition: { next: { approved: done, rejected: failed, timed_out: failed, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`,
    },
    {
        name: "messaging request",
        expectedKind: "messaging request",
        expectedPath: "states.ask.mode",
        yaml: limits => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: disallow-request, version: "1.0.0" }
${limits}
contracts:
  Ask@1:
    schema: { type: object, properties: { q: { type: string } } }
    response: { schema: { type: object, properties: { ok: { type: boolean } } } }
initial: ask
states:
  ask:
    type: messaging
    mode: request
    recipient: { parent: true }
    contract: Ask@1
    input: { q: "ready?" }
    timeoutSeconds: 60
    transition: { next: { responded: done, declined: failed, timed_out: failed, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`,
    },
];

test("E01: exports unlimited constant and allowed state types, and preserves finite defaults", () => {
    assert.equal(WORKFLOW_UNLIMITED_NODE_EXECUTIONS, "unlimited");
    assert.deepEqual([...UNLIMITED_ALLOWED_NODE_TYPES], ["script", "wait", "decision", "messaging", "terminal"]);
    assert.equal(WORKFLOW_DEFAULT_MAX_NODE_EXECUTIONS, 1000);
    assert.equal(WORKFLOW_MAX_NODE_EXECUTIONS, 10000);
    assert.equal(STATE_MAX_VISITS, 10000);
});

test("E01: compiles maxNodeExecutions: unlimited across all 6 allowed state types and round-trips through parseWorkflowIr", () => {
    for (const limitsLine of [
        "limits: { maxNodeExecutions: unlimited }",
        'limits: { maxNodeExecutions: "unlimited" }',
        "limits:\n  maxNodeExecutions: unlimited\n  timeoutSeconds: 3600\n  onExceeded: expired",
    ]) {
        const res = compileWorkflow(ALL_ALLOWED_YAML(limitsLine));
        assert.equal(res.valid, true, `${limitsLine}: ${JSON.stringify(res.diagnostics)}`);
        assert.equal(res.ir.limits.maxNodeExecutions, "unlimited");
        const roundTripped = parseWorkflowIr(JSON.parse(JSON.stringify(res.ir)));
        assert.deepEqual(roundTripped, res.ir);
    }

    // JSON form also compiles and round-trips.
    const jsonWorkflow = JSON.stringify({
        apiVersion: "pilotswarm.dev/v1",
        kind: "Workflow",
        metadata: { name: "json-unlimited", version: "1.0.0" },
        limits: { maxNodeExecutions: "unlimited" },
        initial: "pause",
        states: {
            pause: { type: "wait", seconds: 10, maxVisits: STATE_MAX_VISITS, transition: { next: { elapsed: "pause", exhausted: "done", failure: "failed" } } },
            done: { type: "terminal", outcome: "succeeded" },
            failed: { type: "terminal", outcome: "failed" },
        },
    });
    const jsonRes = compileWorkflow(jsonWorkflow);
    assert.equal(jsonRes.valid, true, JSON.stringify(jsonRes.diagnostics));
    assert.equal(jsonRes.ir.limits.maxNodeExecutions, "unlimited");
    assert.deepEqual(parseWorkflowIr(JSON.parse(JSON.stringify(jsonRes.ir))), jsonRes.ir);
});

test("E01: refuses all 5 disallowed state types when maxNodeExecutions is unlimited, while finite workflows still compile", () => {
    for (const tc of DISALLOWED_CASES) {
        const finiteRes = compileWorkflow(tc.yaml("limits: { maxNodeExecutions: 500 }"));
        assert.equal(finiteRes.valid, true, `finite ${tc.name} should compile: ${JSON.stringify(finiteRes.diagnostics)}`);

        const unlimitedRes = compileWorkflow(tc.yaml("limits: { maxNodeExecutions: unlimited }"));
        assert.equal(unlimitedRes.valid, false, `unlimited ${tc.name} must be refused`);
        const err = unlimitedRes.diagnostics.find(d => d.code === "WORKFLOW_FIELD_INVALID" && d.path === tc.expectedPath);
        assert.ok(err, `expected WORKFLOW_FIELD_INVALID at ${tc.expectedPath}, got ${JSON.stringify(unlimitedRes.diagnostics)}`);
        assert.ok(err.message.includes(tc.expectedKind), `expected message to mention '${tc.expectedKind}': ${err.message}`);
        assert.ok(err.message.includes("'unlimited'"), `expected message to mention 'unlimited': ${err.message}`);
        assert.ok(
            err.message.includes("allowed types are script, wait, decision, messaging send, messaging receive and terminal."),
            `expected allowed types list in message: ${err.message}`,
        );
    }
});

test("E01: rejects invalid maxNodeExecutions tokens with updated diagnostic message", () => {
    for (const bad of ['"UNLIMITED"', '"infinite"', '""', "true", "null", "0", "-1", "1.5", "10001", '"100"']) {
        const res = compileWorkflow(ALL_ALLOWED_YAML(`limits: { maxNodeExecutions: ${bad} }`));
        assert.equal(res.valid, false, `expected maxNodeExecutions=${bad} to fail`);
        const err = res.diagnostics.find(d => d.path === "limits.maxNodeExecutions");
        assert.ok(err, `expected limits.maxNodeExecutions error for ${bad}: ${JSON.stringify(res.diagnostics)}`);
        assert.equal(err.code, "WORKFLOW_FIELD_INVALID");
        assert.ok(
            err.message.startsWith("maxNodeExecutions must be 'unlimited' or an integer from 1 to 10000."),
            `unexpected prefix for ${bad}: ${err.message}`,
        );
        assert.match(err.message, /every state visit counts, including waits, branches and terminals/);
    }
});

test("E01: preserves WORKFLOW_NO_TERMINAL_PATH on unlimited graphs", () => {
    const noExit = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: endless-no-exit, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
catchAll: failed
initial: sleep
states:
  sleep:
    type: wait
    seconds: 10
    transition: { next: { elapsed: tick } }
  tick:
    type: script
    outcomes: [again]
    source: "await setResult('again', {});"
    transition: { next: { again: sleep } }
  failed: { type: terminal, outcome: failed }
`;
    const res = compileWorkflow(noExit);
    assert.equal(res.valid, false);
    assert.ok(
        res.diagnostics.some(d => d.code === "WORKFLOW_NO_TERMINAL_PATH"),
        `expected WORKFLOW_NO_TERMINAL_PATH, got ${JSON.stringify(res.diagnostics)}`,
    );
});

test("E01: parseWorkflowIr validates limits.maxNodeExecutions and enforces allowed state types for unlimited IR", () => {
    const validFinite = compileWorkflow(ALL_ALLOWED_YAML("limits: { maxNodeExecutions: 1 }"));
    assert.equal(validFinite.valid, true, JSON.stringify(validFinite.diagnostics));
    const storedBase = JSON.parse(JSON.stringify(validFinite.ir));
    assert.deepEqual(parseWorkflowIr(storedBase), validFinite.ir);

    // Rejects invalid stored maxNodeExecutions values.
    for (const bad of [0, -1, 1.5, "UNLIMITED", "infinite", "", null, true, false]) {
        assert.throws(
            () => parseWorkflowIr({ ...storedBase, limits: { maxNodeExecutions: bad } }),
            /stored IR limits are invalid/,
            `parseWorkflowIr should reject maxNodeExecutions=${JSON.stringify(bad)}`,
        );
    }

    // Rejects tampered stored IR with maxNodeExecutions: "unlimited" and any of the 5 disallowed state types.
    for (const tc of DISALLOWED_CASES) {
        const finiteCompiled = compileWorkflow(tc.yaml("limits: { maxNodeExecutions: 500 }"));
        assert.equal(finiteCompiled.valid, true, JSON.stringify(finiteCompiled.diagnostics));
        const tampered = JSON.parse(JSON.stringify(finiteCompiled.ir));
        tampered.limits.maxNodeExecutions = "unlimited";
        assert.throws(
            () => parseWorkflowIr(tampered),
            /unlimited/,
            `parseWorkflowIr should reject unlimited IR containing ${tc.name}`,
        );
    }
});
