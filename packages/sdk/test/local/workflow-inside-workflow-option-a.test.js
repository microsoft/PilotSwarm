/**
 * Issue #570 (Option A), on real PostgreSQL 16:
 * 1. Direct agent step (level 0) saves, reads, tests, starts (level 1), controls, and deletes its own Workflows.
 * 2. Spawned specialist sub-agent (level 1) starts its own Workflow (level 2); level-3 start is refused WORKFLOW_NESTING_LIMIT.
 * 3. Inside-Workflow step lists/reads card/starts a packaged definition (<package>/<name>), and a nested spawn state starts a level-2 child Workflow.
 * 4. Enclosing Workflow control (FORBIDDEN), other-session definitions (DEFINITION_NOT_FOUND), approval_respond (FORBIDDEN, mayAnswer: false),
 *    and external person definition writes (403 WORKFLOW_HUMAN_INPUT_DENIED) all remain refused.
 * 5. Packaged agent declaring workflows: is accepted in type: agent steps at save and Start (AGENT_HAS_WORKFLOWS lifted).
 * 6. Aborted session: continue visit (end = "cancel" while outer run active) cancels active direct child Workflows owned by the step session,
 *    while completed (end = "done") visits leave them running.
 */
import { describe, it, expect, vi } from "vitest";
import { PilotSwarmClient } from "../../src/client.ts";
import { registerActivities } from "../../src/session-proxy.ts";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmManagementClient } from "../helpers/local-workers.js";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import { recordSessionRanATurn } from "../helpers/session-first-turn.mjs";
import { FilesystemArtifactStore, publishAgentPackageDir } from "../../src/index.ts";
import { createRegistryWorkflowAgentResolver } from "../../src/workflow/agent-resolver.ts";
import { createPackageWorkflowSource } from "../../src/workflow/session-packages.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson } from "../../src/workflow/json.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { workflowDefinitionFromTool } from "../../src/workflow/definition-tool.ts";
import { startSessionWorkflowTest } from "../../src/workflow/definition-test.ts";
import { spawnWorkflowFromTool } from "../../src/workflow/spawn.ts";
import { readWorkflowFromTool, updateWorkflowFromTool } from "../../src/workflow/tools.ts";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import {
    WORKFLOW_CONTROLLER_VERSION,
    endWorkflowAgentChild,
    workflowAgentChildSessionId,
    workflowAgentSessionId,
    workflowLiveControllerInstanceId,
} from "../../src/workflow/runtime.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const OWNER = { provider: "test", subject: `issue-570-${randomUUID()}` };
const PERSON = { provider: OWNER.provider, subject: OWNER.subject, displayName: "Ada Lovelace" };
const ACTOR = { kind: "system", name: "issue-570-test" };

const OUTER_YAML = (sessionMode = "new") => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: outer-wf, version: "1.0.0" }
initial: work
states:
  work:
    type: agent
    session: ${sessionMode}
    invoke: { prompt: "Run specialist work." }
    timeoutSeconds: 600
    transition: { next: { done: finish, failure: failed } }
  finish: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;

const WAIT_YAML = (name = "child-watch", seconds = 60) => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: ${name}, version: "1.0.0" }
initial: hold
states:
  hold: { type: wait, seconds: ${seconds}, transition: { next: { elapsed: done } } }
  done: { type: terminal, outcome: succeeded }
`;

const SPAWN_YAML = (name, childDefName) => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: ${name}, version: "1.0.0" }
initial: go
states:
  go:
    type: spawn
    definition: ${childDefName}
    transition: { next: { started: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;

function makeRecordingDuroxide() {
    const enqueued = [];
    const started = [];
    const statuses = new Map();
    return {
        enqueued,
        started,
        statuses,
        startOrchestrationVersioned: async (id, name, input, version) => {
            started.push({ id, name, input, version });
            statuses.set(id, "Running");
        },
        enqueueEvent: async (id, queue, data) => {
            enqueued.push({ id, queue, data });
        },
        getStatus: async (id) => ({ status: statuses.get(id) ?? "Running" }),
    };
}

async function setupOuterTree(h, { sessionMode = "new" } = {}) {
    const parent = randomUUID();
    await h.catalog.createSession(parent, { owner: OWNER, ...rootBinding() });
    await recordSessionRanATurn(h.catalog, parent);

    const outerWf = randomUUID();
    const outerRunId = randomUUID();
    const compiled = compileWorkflow(OUTER_YAML(sessionMode));
    expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
    expect((await h.catalog.createWorkflowSession(outerWf, {
        parentSessionId: parent,
        owner: OWNER,
        creationConfig: { workflow: { requestSha256: `outer-${outerWf}` } },
    })).created).toBe(true);
    await h.store.createDefinition({
        workflowSessionId: outerWf,
        parentSessionId: parent,
        notifyParent: false,
        yaml: OUTER_YAML(sessionMode),
        compiled,
        actor: ACTOR,
        operationId: "create-outer",
        requestSha256: `outer-${outerWf}`,
        publish: true,
        title: "Workflow: outer-wf",
        start: {
            runId: outerRunId,
            mode: "live",
            controllerInstanceId: workflowLiveControllerInstanceId(outerWf),
            inputsText: "{}",
            kvText: "{}",
            testAgentMode: null,
            controllerVersion: WORKFLOW_CONTROLLER_VERSION,
        },
    });
    const nodeExecutionId = nodeExecutionIdFor(outerRunId, "root", "work", 1);
    const stepSession = sessionMode === "continue"
        ? workflowAgentSessionId(outerRunId, "work")
        : workflowAgentChildSessionId(nodeExecutionId);
    expect(await h.store.enterNode({
        runId: outerRunId,
        nodeExecutionId,
        scopeId: "root",
        nodeId: "work",
        ordinal: 1,
        nodeType: "agent",
        predecessorId: null,
        arrivalRoute: null,
        inputText: canonicalJson({}),
        kvRevision: 1,
        waitSeconds: null,
        immediate: null,
        agent: {
            childSessionId: stepSession,
            controllingSessionId: parent,
            task: { source: "prompt", prompt: "Run specialist work." },
            outcomes: ["done"],
            outputSchema: null,
            timeoutSeconds: 600,
            ...(sessionMode === "continue" ? { session: "continue" } : {}),
        },
    })).toMatchObject({ admitted: true });
    await h.catalog.createSession(stepSession, { parentSessionId: outerWf, owner: OWNER });
    await recordSessionRanATurn(h.catalog, stepSession);

    const specialist = randomUUID();
    await h.catalog.createSession(specialist, { parentSessionId: stepSession, owner: OWNER });
    await recordSessionRanATurn(h.catalog, specialist);

    return { parent, outerWf, outerRunId, nodeExecutionId, stepSession, specialist };
}

function defTool(host, callerSessionId, args, callId = `tc-${randomUUID()}`) {
    return workflowDefinitionFromTool(args, {
        callerSessionId,
        host,
        toolCallId: callId,
        owner: OWNER,
        binding: async () => null,
        nestingLevel: null,
    }).then((raw) => JSON.parse(raw));
}

describe("Issue #570 Option A: sessions inside a Workflow run their own Workflows", () => {
    it("allows direct agent step (level 0) and spawned specialist (level 1) to save/start/control/delete own Workflows and enforces effectiveLevel <= 2", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        const duroxideClient = makeRecordingDuroxide();
        const host = { catalog: h.catalog, store: h.store, duroxideClient, scripts: true };
        try {
            const { outerWf, stepSession, specialist } = await setupOuterTree(h);

            const saved = await defTool(host, stepSession, { operation: "save", name: "step-watch", yaml: WAIT_YAML("step-watch") });
            expect(saved).toMatchObject({ ok: true, operation: "save", name: "step-watch", revision: 1, valid: true });

            const read = await defTool(host, stepSession, { operation: "read", name: "step-watch" });
            expect(read).toMatchObject({ ok: true, operation: "read", name: "step-watch" });

            const started = await defTool(host, stepSession, { operation: "start", name: "step-watch", inputs: {} });
            expect(started).toMatchObject({ ok: true, operation: "start", name: "step-watch", revision: 1 });
            expect((await h.store.readWorkflowLineage(started.workflowId))?.level).toBe(1);

            const paused = JSON.parse(await updateWorkflowFromTool(
                { workflow_id: started.workflowId, operation: "pause", operation_id: "op-pause-1" },
                { callerSessionId: stepSession, host },
            ));
            expect(paused).toMatchObject({ ok: true, operation: "pause" });

            const cancelled = JSON.parse(await updateWorkflowFromTool(
                { workflow_id: started.workflowId, operation: "cancel", operation_id: "op-cancel-1" },
                { callerSessionId: stepSession, host },
            ));
            expect(cancelled).toMatchObject({ ok: true, operation: "cancel" });

            const testBench = await startSessionWorkflowTest(host, {
                ownerSessionId: stepSession,
                definition: { name: "step-watch" },
                inputs: {},
                fixtures: [],
                operationId: "op-test-inside-1",
                actor: { kind: "agent", sessionId: stepSession },
                owner: async () => OWNER,
                binding: async () => null,
            });
            expect(testBench).toMatchObject({ name: "step-watch", revision: 1 });

            const legacySpawn = JSON.parse(await spawnWorkflowFromTool(
                { yaml: WAIT_YAML("legacy-watch"), state: "published", start: true, key: "legacy-k1" },
                { toolCallId: "tc-legacy-1" },
                {
                    parentSessionId: stepSession,
                    enabled: () => true,
                    resolveOwner: async () => OWNER,
                    captureToolBinding: async () => ({ parentSessionId: stepSession, owner: OWNER, config: {}, tools: [], capabilities: [], sourceRevisions: {}, mcpServers: {} }),
                    workflowHost: async () => host,
                },
            ));
            expect(legacySpawn).toMatchObject({ ok: true });

            const deleted = await defTool(host, stepSession, { operation: "delete", name: "step-watch", operation_id: "op-del-1" });
            expect(deleted).toMatchObject({ ok: true, name: "step-watch" });

            const specYaml = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: spec-watch, version: "1.0.0" }
initial: sub
states:
  sub:
    type: agent
    invoke: { prompt: "Deep." }
    timeoutSeconds: 600
    transition: { next: { done: finish, failure: failed } }
  finish: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;
            const specSaved = await defTool(host, specialist, { operation: "save", name: "spec-watch", yaml: specYaml });
            expect(specSaved).toMatchObject({ ok: true, revision: 1, valid: true });

            const specStarted = await defTool(host, specialist, { operation: "start", name: "spec-watch", inputs: {} });
            expect(specStarted).toMatchObject({ ok: true, name: "spec-watch", revision: 1 });
            expect((await h.store.readWorkflowLineage(specStarted.workflowId))?.level).toBe(2);

            const deepNodeId = nodeExecutionIdFor(specStarted.runId, "root", "sub", 1);
            const deepStep = workflowAgentChildSessionId(deepNodeId);
            await h.store.enterNode({
                runId: specStarted.runId,
                nodeExecutionId: deepNodeId,
                scopeId: "root",
                nodeId: "sub",
                ordinal: 1,
                nodeType: "agent",
                predecessorId: null,
                arrivalRoute: null,
                inputText: "{}",
                kvRevision: 1,
                waitSeconds: null,
                immediate: null,
                agent: {
                    childSessionId: deepStep,
                    controllingSessionId: specialist,
                    task: { source: "prompt", prompt: "Deep." },
                    outcomes: ["done"],
                    outputSchema: null,
                    timeoutSeconds: 600,
                },
            });
            await h.catalog.createSession(deepStep, { parentSessionId: specStarted.workflowId, owner: OWNER });
            const deepSaved = await defTool(host, deepStep, { operation: "save", name: "too-deep", yaml: WAIT_YAML("too-deep") });
            expect(deepSaved).toMatchObject({ ok: true, valid: true });
            const deepStart = await defTool(host, deepStep, { operation: "start", name: "too-deep", inputs: {} });
            expect(deepStart).toMatchObject({ ok: false, error: { code: "WORKFLOW_NESTING_LIMIT" } });

            for (const caller of [stepSession, specialist]) {
                const ctrl = JSON.parse(await updateWorkflowFromTool(
                    { workflow_id: outerWf, operation: "pause", operation_id: `op-forbid-${caller}` },
                    { callerSessionId: caller, host },
                ));
                expect(ctrl).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
            }
        } finally {
            await h.stop();
        }
    });

    it("supports package definitions, nested spawn states, and AGENT_HAS_WORKFLOWS lift while keeping approval_respond and external person writes refused", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        const duroxideClient = makeRecordingDuroxide();
        const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue570-art-"));
        const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue570-pkg-"));
        const mgmt = new PilotSwarmManagementClient({
            store: getEnv().store,
            duroxideSchema: getEnv().duroxideSchema,
            cmsSchema: getEnv().cmsSchema,
            factsSchema: getEnv().factsSchema,
            workflowCommands: {},
        });
        await mgmt.start();
        try {
            const tag = randomUUID().slice(0, 8);
            const pkgName = `spec-kit-${tag}`;
            const write = (rel, text) => {
                const full = path.join(pkgDir, rel);
                fs.mkdirSync(path.dirname(full), { recursive: true });
                fs.writeFileSync(full, text);
            };
            write("plugin.json", JSON.stringify({ name: pkgName, version: "1.0.0", description: "Specialist kit." }));
            write("agents/watcher-agent.agent.md", "---\nname: watcher-agent\ndescription: Specialist.\nschemaVersion: 1\nversion: 1.0.0\nworkflows: [pkg-watch]\n---\nYou watch.\n");
            write("workflows/pkg-watch/workflow.yaml", WAIT_YAML("pkg-watch", 30));
            write("workflows/pkg-watch/card.md", "---\nname: pkg-watch\ndescription: Watches.\nwhenToUse: When watching.\noutcomes:\n  done: Done.\neffects: Wait.\n---\n");

            const artifactStore = new FilesystemArtifactStore(artifactDir);
            write("CHANGELOG.md", "## 1.0.0\n");
            await publishAgentPackageDir({ catalog: h.catalog, artifactStore }, {
                dir: pkgDir,
                scope: "shared",
                owner: OWNER,
                createdBy: "issue-570-test",
                isAdmin: false,
            });
            const host = {
                catalog: h.catalog,
                store: h.store,
                duroxideClient,
                scripts: true,
                resolveAgent: createRegistryWorkflowAgentResolver(h.catalog),
                packageWorkflows: createPackageWorkflowSource({ catalog: h.catalog, artifactStore }),
            };

            const { parent, stepSession } = await setupOuterTree(h);

            const delegateYaml = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: delegate-specialist, version: "1.0.0" }
initial: ask
states:
  ask:
    type: agent
    invoke: { agent: { name: watcher-agent, package: ${pkgName} } }
    timeoutSeconds: 600
    transition: { next: { ok: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;
            const delSaved = (await saveSessionWorkflowDefinition(host, {
                ownerSessionId: parent,
                name: "delegate-specialist",
                yaml: delegateYaml,
                expected: null,
                actor: { kind: "session", sessionId: parent },
                operationId: "save-delegate-1",
                by: "session",
            })).receipt;
            expect(delSaved).toMatchObject({ revision: 1, valid: true });
            const delStarted = await startSessionWorkflowDefinition(host, {
                ownerSessionId: parent,
                definition: { definitionId: delSaved.definitionId },
                inputs: {},
                actor: { kind: "agent", sessionId: parent },
                operationId: "start-delegate-1",
            });
            expect(delStarted).toMatchObject({ name: "delegate-specialist", revision: 1 });

            const listed = await defTool(host, stepSession, { operation: "list" });
            expect(listed.ok).toBe(true);
            expect(listed.canStart.some((item) => item.name === `${pkgName}/pkg-watch`)).toBe(true);

            const card = await defTool(host, stepSession, { operation: "card", name: `${pkgName}/pkg-watch` });
            expect(card).toMatchObject({ ok: true, operation: "card", name: `${pkgName}/pkg-watch` });

            const pkgStarted = await defTool(host, stepSession, { operation: "start", name: `${pkgName}/pkg-watch`, inputs: {} });
            expect(pkgStarted).toMatchObject({ ok: true, operation: "start", name: `${pkgName}/pkg-watch`, revision: 1 });
            expect((await h.store.readWorkflowLineage(pkgStarted.workflowId))?.level).toBe(1);

            const leafSaved = await defTool(host, stepSession, { operation: "save", name: "leaf-wf", yaml: WAIT_YAML("leaf-wf") });
            const parentSpawnSaved = await defTool(host, stepSession, { operation: "save", name: "spawner-wf", yaml: SPAWN_YAML("spawner-wf", "leaf-wf") });
            expect(leafSaved.valid && parentSpawnSaved.valid).toBe(true);
            const spawnerStarted = await defTool(host, stepSession, { operation: "start", name: "spawner-wf", inputs: {} });
            expect(spawnerStarted.ok).toBe(true);

            const spawnNodeId = nodeExecutionIdFor(spawnerStarted.runId, "root", "go", 1);
            await h.store.enterNode({
                runId: spawnerStarted.runId,
                nodeExecutionId: spawnNodeId,
                scopeId: "root",
                nodeId: "go",
                ordinal: 1,
                nodeType: "spawn",
                predecessorId: null,
                arrivalRoute: null,
                inputText: "{}",
                kvRevision: 1,
                waitSeconds: null,
                immediate: null,
            });
            const spawnedChild = await startSessionWorkflowDefinition(host, {
                ownerSessionId: stepSession,
                parentSessionId: spawnerStarted.workflowId,
                spawn: { nodeExecutionId: spawnNodeId },
                definition: { name: "leaf-wf" },
                inputs: {},
                notifyParent: true,
                actor: { kind: "system", name: "workflow-spawn" },
                operationId: `spawn-op-${randomUUID()}`,
                owner: OWNER,
            });
            expect(spawnedChild.revision).toBe(1);
            expect((await h.store.readWorkflowLineage(spawnedChild.workflowId))?.level).toBe(2);

            const personErr = await mgmt.saveSessionWorkflowDefinition(
                stepSession,
                { name: "person-blocked", yaml: WAIT_YAML("person-blocked"), operationId: "p-save-1" },
                { principal: PERSON },
            ).then(() => null, (err) => err);
            expect(personErr).toMatchObject({ code: "WORKFLOW_HUMAN_INPUT_DENIED", status: 403 });

            const approvalYaml = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: consent-wf, version: "1.0.0" }
initial: consent
states:
  consent:
    type: approval
    question: Approve?
    timeoutSeconds: 3600
    transition: { next: { approved: done, rejected: failed, timed_out: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;
            const appSaved = await defTool(host, stepSession, { operation: "save", name: "consent-wf", yaml: approvalYaml });
            expect(appSaved.ok).toBe(true);
            const appStarted = await defTool(host, stepSession, { operation: "start", name: "consent-wf", inputs: {} });
            expect(appStarted.ok).toBe(true);
            const approvalNodeId = nodeExecutionIdFor(appStarted.runId, "root", "consent", 1);
            await h.store.enterNode({
                runId: appStarted.runId,
                nodeExecutionId: approvalNodeId,
                scopeId: "root",
                nodeId: "consent",
                ordinal: 1,
                nodeType: "approval",
                predecessorId: null,
                arrivalRoute: null,
                inputText: "{}",
                kvRevision: 1,
                waitSeconds: null,
                immediate: null,
                approval: { question: "Approve?", timeoutSeconds: 3600, forbidden: false },
            });
            const readView = JSON.parse(await readWorkflowFromTool(
                { workflow_id: appStarted.workflowId },
                { callerSessionId: stepSession, host },
            ));
            expect(readView.ok).toBe(true);
            const approvalExec = [...(readView.run.openExecutions ?? []), ...(readView.run.nodeExecutions ?? [])].find((e) => e.approval?.approvalId === approvalNodeId);
            expect(approvalExec?.approval?.mayAnswer).toBe(false);

            const approveResp = JSON.parse(await updateWorkflowFromTool(
                {
                    workflow_id: appStarted.workflowId,
                    run_id: appStarted.runId,
                    operation: "approval_respond",
                    approval_id: approvalNodeId,
                    context_sha256: approvalExec.approval.contextSha256,
                    decision: "approved",
                    operation_id: "op-approve-inside",
                },
                { callerSessionId: stepSession, host },
            ));
            expect(approveResp).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
        } finally {
            await mgmt.stop();
            await h.stop();
            fs.rmSync(artifactDir, { recursive: true, force: true });
            fs.rmSync(pkgDir, { recursive: true, force: true });
        }
    });

    it("cancels active direct child Workflows when a session: continue visit aborts (end = cancel), and leaves them running on end = done", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        const duroxideClient = makeRecordingDuroxide();
        const host = { catalog: h.catalog, store: h.store, duroxideClient, scripts: true };
        try {
            const aborted = await setupOuterTree(h, { sessionMode: "continue" });
            const savedA = await defTool(host, aborted.stepSession, { operation: "save", name: "leak-check", yaml: WAIT_YAML("leak-check") });
            expect(savedA.ok).toBe(true);
            const childA = await defTool(host, aborted.stepSession, { operation: "start", name: "leak-check", inputs: {} });
            expect(childA.ok).toBe(true);
            expect((await h.store.readRun(childA.runId))?.status).toBe("admitted");

            await h.store.completeNode(aborted.nodeExecutionId, {
                outcome: "timed_out",
                resultKind: "runtime_error",
                valueText: canonicalJson({ code: "timed_out", message: "step timed out" }),
                winner: "deadline",
            });
            const stoppedTurns = [];
            const resA = await endWorkflowAgentChild(h.store, duroxideClient, aborted.nodeExecutionId, {
                stopTurn: async (sid, reason, reqId) => { stoppedTurns.push({ sid, reason, reqId }); },
            });
            expect(resA).toEqual({ end: "cancel", sent: false });
            expect(stoppedTurns).toHaveLength(1);

            const afterCancel = await h.store.readRun(childA.runId);
            expect(afterCancel?.status).toBe("cancelled");
            expect(afterCancel?.terminalError?.details?.requestedBy).toBe(aborted.stepSession);
            expect(duroxideClient.enqueued.some((m) => m.id === workflowLiveControllerInstanceId(childA.workflowId))).toBe(true);

            const resAReplay = await endWorkflowAgentChild(h.store, duroxideClient, aborted.nodeExecutionId, {
                afterSpawn: true,
                stopTurn: async () => {},
            });
            expect(resAReplay).toEqual({ end: "cancel", sent: false });

            const completed = await setupOuterTree(h, { sessionMode: "continue" });
            const savedB = await defTool(host, completed.stepSession, { operation: "save", name: "keep-alive", yaml: WAIT_YAML("keep-alive") });
            expect(savedB.ok).toBe(true);
            const childB = await defTool(host, completed.stepSession, { operation: "start", name: "keep-alive", inputs: {} });
            expect(childB.ok).toBe(true);

            await h.store.completeNode(completed.nodeExecutionId, {
                outcome: "done",
                resultKind: "business",
                valueText: "null",
                winner: "agent",
            });
            const resB = await endWorkflowAgentChild(h.store, duroxideClient, completed.nodeExecutionId, {
                stopTurn: async () => { throw new Error("stopTurn must not run on active done visit"); },
            });
            expect(resB).toEqual({ end: "done", sent: false });
            expect((await h.store.readRun(childB.runId))?.status).toBe("admitted");
        } finally {
            await h.stop();
        }
    });

    it("exercises the real session-proxy runTurn controlToolBridge for an inside-Workflow session (workflow_definition, update_workflow, spawn_workflow allowed; SESSION_TITLE_REFUSED kept)", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        const duroxideClient = makeRecordingDuroxide();
        const startSpy = vi.spyOn(PilotSwarmClient.prototype, "start").mockImplementation(async function () {
            this.duroxideClient = duroxideClient;
        });
        const stopSpy = vi.spyOn(PilotSwarmClient.prototype, "stop").mockResolvedValue(undefined);
        try {
            const { stepSession, outerWf } = await setupOuterTree(h);
            const observed = {};
            const harness = makeRunTurnHarness({
                turn: async (opts) => {
                    const bridge = opts.controlToolBridge;
                    observed.saved = JSON.parse(await bridge.workflowDefinition(
                        { operation: "save", name: "bridge-watch", yaml: WAIT_YAML("bridge-watch") },
                        { toolCallId: "tc-bridge-save" },
                    ));
                    observed.started = JSON.parse(await bridge.workflowDefinition(
                        { operation: "start", name: "bridge-watch", inputs: {} },
                        { toolCallId: "tc-bridge-start" },
                    ));
                    observed.paused = JSON.parse(await bridge.updateWorkflow({
                        workflow_id: observed.started.workflowId,
                        operation: "pause",
                        operation_id: "op-bridge-pause",
                    }));
                    observed.enclosingPaused = JSON.parse(await bridge.updateWorkflow({
                        workflow_id: outerWf,
                        operation: "pause",
                        operation_id: "op-bridge-outer",
                    }));
                    observed.legacySpawn = JSON.parse(await bridge.spawnWorkflow(
                        { yaml: WAIT_YAML("bridge-legacy"), state: "published", start: true, key: "bridge-k1" },
                        { toolCallId: "tc-bridge-legacy" },
                    ));
                    observed.titleRefused = await bridge.setSessionModel({ title: "Blocked Inside Rename" });
                    return { type: "completed", content: "bridge ok", events: [] };
                },
                managerExtras: {
                    workflowScriptsEnabled: true,
                    refreshModelProviders: async () => {},
                    normalizeModelRef: (m) => m,
                    captureWorkflowToolBinding: async () => ({
                        parentSessionId: stepSession,
                        owner: OWNER,
                        config: {},
                        tools: [],
                        capabilities: [],
                        sourceRevisions: {},
                        mcpServers: {},
                    }),
                    captureWorkflowWorkspace: async () => ({ workspace: null, defaults: null }),
                },
            });
            const bridgeCatalog = new Proxy(h.catalog, { get: (target, prop) => prop === "providers" ? null : typeof target[prop] === "function" ? target[prop].bind(target) : target[prop] });
            registerActivities(
                { registerActivity: (name, fn) => { harness.handlers[name] = fn; } },
                harness.sessionManager,
                null,
                undefined,
                bridgeCatalog,
                undefined,
                "fixture://issue-570-bridge",
            );
            await harness.runTurn(stepSession, { prompt: "Run nested workflow.", config: { model: "openai:gpt-4.1" } });

            expect(observed.saved).toMatchObject({ ok: true, operation: "save", name: "bridge-watch", revision: 1, valid: true });
            expect(observed.started).toMatchObject({ ok: true, operation: "start", name: "bridge-watch", revision: 1 });
            expect((await h.store.readWorkflowLineage(observed.started.workflowId))?.level).toBe(1);
            expect(observed.paused).toMatchObject({ ok: true, operation: "pause" });
            expect(observed.enclosingPaused).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
            expect(observed.legacySpawn).toMatchObject({ ok: true });
            expect(String(observed.titleRefused)).toContain("SESSION_TITLE_REFUSED");
        } finally {
            startSpy.mockRestore();
            stopSpy.mockRestore();
            await h.stop();
        }
    });
});
