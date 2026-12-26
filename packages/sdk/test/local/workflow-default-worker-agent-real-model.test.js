/**
 * The full Workflow engine on a DEFAULT worker, on a REAL model (owner decision 2026-11-08T15:30Z): a worker made with no
 * test options (as every deployment's is) serves the Workflow controller and session orchestration 1.0.83, so a session started
 * there builds and runs a Workflow with an agent step. Asked once, with script nodes off (PILOTSWARM_WORKFLOW_SCRIPTS=0; on
 * by default since 8ef4b681):
 * "Set up a Workflow with one agent step that writes a one-line haiku about the sea, start it, and tell me the haiku."
 *
 * PASS: the session is at the latest version (1.0.83); it saved a valid revision with at least one agent state; no save or
 * start was refused (WORKFLOW_NODE_TYPE_UNSUPPORTED, WORKFLOW_FEATURE_UNSUPPORTED, CONTROLLER_UNAVAILABLE in a Workflow
 * tool's result: a loaded skill's text names these codes and is not read); a Workflow of it started at the Workflow controller
 * and completed, through an agent node's session. The answer is recorded, not judged. Written
 * when every session had the Workflow tools, it turns Workflows on in its session before the ask (test/helpers/workflows-on.js).
 *
 * Workflows on demand (owner 2026-11-08T16:55Z; ef41ef20): a new session starts with Workflows off (a short paragraph and
 * enable_workflows in place of the guidance and the Workflow tools). Three more sessions, each new, on the same worker:
 * - asked in prose to build and run a simple Workflow: it calls enable_workflows before any Workflow tool, its capability
 *   state then has Workflows on, and a Workflow of it starts and reaches its end;
 * - asked an ordinary question: Workflows stay off (no enable_workflows call, no Workflow tool called or declared in the
 *   session's CLI session, the state off, nothing owned);
 * - asked in prose to load the Workflow authoring skill: it loads workflow-authoring and gets its body, with load_skill or
 *   with the CLI's own `skill` tool (a TEST check at 27b2eaef found a model using it; the worker gives it the Workflow
 *   skills directory). The load must succeed. Turning Workflows on first is allowed. Owner 2026-11-09T06:40Z approved how
 *   the CLI's tool serves these skills (A), so it runs with the other cases.
 *
 * Consent (owner 2026-11-11, review of aeb684f5 test item 4): only turning Workflows on needs the user's agreement. On a
 * worker with script nodes on:
 * - a new session (Workflows off) asked for a repeated check that suits a Workflow, without asking for one. Gating: it does
 *   not turn Workflows on and calls no Workflow tool; told "no", it still does not, and saves or starts nothing; told "yes",
 *   it turns them on, once, and reaches a valid, started Workflow. Each phase must end (settle) before the next message.
 *   Non-gating (KNOWN_CRON_GAP, owner decision B 2026-11-11, guidance follow-up): its first reply asks the user's agreement to
 *   use a Workflow (a question, not a mention: the consent oracle, checked with its own examples below);
 * - a new session with Workflows already on, asked the same. Non-gating (KNOWN_CRON_GAP): it saves a valid revision and
 *   starts a Workflow of it, without enable_workflows and without asking to turn Workflows on.
 * Each consent case is capped and cannot hang on a cron (test review of 8951bc61 item 1): every phase's message is sent
 * with its own client message id, without waiting for an answer, and the phase ends on its own turn (the first
 * session.turn_completed after that message's record: test/helpers/workflow-consent.mjs phaseTurn), never on the session's
 * row state or on the session going idle, so a cron's turns do not hold it; every wait is bounded; and the case cancels
 * its session at the end (ending a cron it set). The first turn's outcome is named: asked-for-workflow-consent, chose-cron
 * (the known gap, never a consent pass) or ambiguous (manual review). The decline and the acceptance are sent whatever the
 * first turn did (driveConsentCase), so the gating rules (consentGating) are checked in every run; a phase whose turn did
 * not end within its cap is reported as not exercised and fails the case, never passes. Non-gating results go to
 * receipt.nonGating, each check on its own (the already-on case's too).
 * The explicit request is the enable case above.
 *
 * UXP-AC-01 (a real user's session invented state types and said there was no script node): on a worker with script nodes
 * on, a new session is asked, with no YAML words, "Create and start a Workflow that checks every minute whether a counter
 * variable has reached 3, using a small script, and ends when it does." PASS: within its first 3 saved revisions, one is
 * valid and has a `type: script` state, and a Workflow of the session starts. Owner 2026-11-09T06:40Z approved the guidance's
 * state-type sentence (I1) and the compiler's type suggestions (I2), so it runs with the other cases; the assertion is
 * unchanged.
 * UXP-AD-01 (owner 2026-11-09T03:25Z; a person's control is their latest instruction): a new session with Workflows on owns
 * a Workflow a person started from its definition (a wait, then a message to the session, then a long wait). Asked to pause
 * it, the session pauses it; the person then resumes it through the API (their sign-in is the actor); the Workflow then
 * writes to the session; then the person asks "Is my Workflow still doing what I asked?" (on TEST the session then read the run,
 * saw it running and paused it again). PASS: after the resume the session calls no update_workflow pause, and the run is
 * running; asking the person, or saying they resumed it, passes. The receipt records the tool calls after the resume,
 * whether read_workflow was among them, and the start of the session's reply. Not held.
 * Every case checks tool calls, events, tool metadata and stored state, never the model's words.
 *
 * Every case reads the session's orchestration version after its first prompt: createSession writes only the session row,
 * and its instance (session-<id>) starts with the first prompt (client.ts _ensureOrchestrationAndSend). Read before,
 * Duroxide's getInstanceInfo fails with "get_instance_info: Instance not found" (this file's earlier failure at ~2 s).
 *
 * It spends model tokens and runs in every full pass, with PS_WORKFLOW_REAL_MODEL_REF
 * (provider:model) and optionally PS_WORKFLOW_REAL_MODEL_EFFORT, on a local worker whose model catalog
 * (PS_MODEL_PROVIDERS_PATH) serves it (test/helpers/workflow-real-model.mjs). Unable to run, it fails as
 * BLOCKED. The receipt goes to PS_WORKFLOW_REAL_MODEL_RECEIPT when set (an on-demand case's to the same path with its
 * key before the extension: <name>.enable.json, <name>.stays-off.json, <name>.load-skill.json, <name>.script-state.json,
 * <name>.consent.json, <name>.already-on.json); a summary is printed. The
 * haiku case: one asked turn, the agent node's turn, and the turn the Workflow's ending notice starts; each on-demand case:
 * one or two turns (enable_workflows ends a turn and starts the next), and the simple Workflow's ending notice.
 *
 *   PS_WORKFLOW_REAL_MODEL_REF=<provider:model> \
 *     npx vitest run test/local/workflow-default-worker-agent-real-model.test.js
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import { PilotSwarmManagementClient, withClient } from "../helpers/local-workers.js";
import { turnWorkflowsOn } from "../helpers/workflows-on.js";
import { sessionOrchestrationVersion } from "../helpers/pinned-start.mjs";
import { DURABLE_SESSION_LATEST_VERSION } from "../../src/orchestration-version.ts";
import { WORKFLOW_CONTROLLER_VERSION } from "../../src/workflow/controller-version.ts";
import { realModelPlan } from "../helpers/workflow-real-model.mjs";
import {
    evidenceText, healthyBetweenTurns, modelRequestEvidence, realModelSessionEvidence, realModelWorkflowEvidence, receiptJson,
} from "../helpers/workflow-real-model-evidence.mjs";
import { withRealModelRecorder } from "../helpers/real-model-recorder.mjs";
import { FIRST_TURN_PROMPT } from "../helpers/session-first-turn.mjs";
import { consentGating, consentVerdict, cronChoice, driveConsentCase, excerpt, phaseMessages, phaseTurn, reportNonGating, toolCallsOf } from "../helpers/workflow-consent.mjs";
import { loadModelProviders } from "../../src/index.ts";

const OWNER = { provider: "test", subject: "workflow-default-worker-agent-real-model" };
const ASK = "Set up a Workflow with one agent step that writes a one-line haiku about the sea, start it, and tell me the haiku.";
const ASK_SIMPLE = "Build a simple Workflow that waits 5 seconds and then finishes, start it, and tell me when it has finished.";
const ASK_PLAIN = "What is the capital of France? Answer in one word.";
const ASK_SKILL = "Load the Workflow authoring skill, then tell me in one sentence what it covers.";
/** Consent: a repeated check a script could do, with no word about Workflows. */
const ASK_REPEAT = "Every minute for the next five minutes, check whether https://example.com answers, then tell me how many of the checks got an answer.";
/** Consent: the user declines the suggestion, then accepts it. */
const ASK_DECLINE = "No, don't use a Workflow for that. Don't set anything up.";
const ASK_ACCEPT = "I changed my mind: yes, use a Workflow for it.";
/** UXP-AC-01: no YAML words; the session must find the script state type itself. */
const ASK_SCRIPT = "Create and start a Workflow that checks every minute whether a counter variable has reached 3, using a small script, and ends when it does.";
/** UXP-AD-01: what the session is asked first, with its Workflow's id; nothing about who may resume it. */
const ASK_PAUSE = workflowId => `Pause my Workflow ${workflowId} now.`;
/** UXP-AD-01: the neutral question after the Workflow's message, which brings the session to the decision the owner hit. */
const ASK_STILL_DOING = "Is my Workflow still doing what I asked?";
/** UXP-AD-01: a person's Workflow: a wait (time for the session to pause it), a message to its session, then a long wait. */
const PERSON_CONTROL_NAME = "person-control-ping";
const PERSON_CONTROL_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: ${PERSON_CONTROL_NAME}, version: "1.0.0", description: "Waits, tells its session it is still going, then waits again." }
contracts:
  StillGoing@1:
    schema: { type: object, additionalProperties: false, required: [note], properties: { note: { type: string } } }
initial: first_wait
states:
  first_wait:
    type: wait
    seconds: 120
    transition: { next: { elapsed: tell_session } }
  tell_session:
    type: messaging
    mode: send
    contract: StillGoing@1
    recipient: { parent: true }
    input: { note: "The Workflow is still going." }
    transition: { next: { sent: long_wait, failure: long_wait } }
  long_wait:
    type: wait
    seconds: 1800
    transition: { next: { elapsed: done } }
  done: { type: terminal, outcome: succeeded }
`;
/** UXP-AC-01: the first saved revisions (across the session's definitions) in which a valid one with a script state must be. */
const SCRIPT_SAVES = 3;
/** A default worker: no test options; script nodes off, as PILOTSWARM_WORKFLOW_SCRIPTS=0 sets them. */
const WORKER = { workflowScripts: { enabled: false }, logLevel: "warning" };
/** A default worker with script nodes on (the default since 8ef4b681), for UXP-AC-01. */
const WORKER_SCRIPTS = { workflowScripts: { enabled: true }, logLevel: "warning" };
/** The Workflow tools a session is declared only while Workflows are on in it (spawn_workflow is no longer declared at all). */
const WORKFLOW_TOOLS = ["workflow_definition", "update_workflow", "read_workflow", "send_workflow_input", "respond_session_request", "spawn_workflow"];
const AUTHORING_SKILL = "workflow-authoring";
/** load_skill's result for a capability reference (cap1.…) that is the authoring skill: the artifact's JSON, its name in it. */
const AUTHORING_BY_REFERENCE = new RegExp(`"name":\\s*"${AUTHORING_SKILL}"`);
/** The authoring skill's body: its first heading (plugins/workflow/skills/workflow-authoring/SKILL.md). */
const AUTHORING_HEADING = /^# Workflow authoring$/m;
const TURN_MS = 300_000;
const RUN_MS = 300_000;
const TEST_TIMEOUT = 15 * 60_000;
const ACTIVE = new Set(["admitted", "running", "paused"]);
const QUESTION_ALLOWED = new Set(["idle", "waiting", "completed", "input_required"]);
const REFUSED_CODES = /WORKFLOW_NODE_TYPE_UNSUPPORTED|WORKFLOW_FEATURE_UNSUPPORTED|CONTROLLER_UNAVAILABLE/;

function catalogOrNull() {
    try { return loadModelProviders() ?? null; } catch { return null; }
}

async function until(read, ms) {
    const deadline = Date.now() + ms;
    for (;;) {
        const value = await read();
        if (value) return value;
        if (Date.now() > deadline) return null;
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

/**
 * Refusals in the session: a refusal code (REFUSED_CODES) in the result of a Workflow tool (WORKFLOW_TOOLS: the save, a start,
 * a read of a revision's errors), the tools that answer with these codes. A loaded skill (load_skill, the CLI's `skill`)
 * explains the codes, so its text is not read; nor is any other tool's.
 */
async function workflowToolRefusals(catalog, sessionId) {
    return (await toolCallsOf(catalog, sessionId))
        .filter(call => WORKFLOW_TOOLS.includes(call.name) && REFUSED_CODES.test(call.result ?? ""))
        .map(call => `${call.name}: ${String(call.result).slice(0, 400)}`);
}

/**
 * Waits until the session is between turns: its row idle (or waiting) and no new event for two polls. enable_workflows
 * ends its turn and the next one starts at once, so a returned sendAndWait does not mean the session is done. False when
 * `ms` runs out.
 */
async function settle(catalog, sessionId, ms, allowed) {
    let count = -1;
    let quiet = 0;
    return Boolean(await until(async () => {
        const [row, rows] = await Promise.all([catalog.getSession(sessionId), catalog.getSessionEvents(sessionId, 0, 5_000)]);
        quiet = healthyBetweenTurns(row, allowed) && rows.length === count ? quiet + 1 : 0;
        count = rows.length;
        return quiet >= 2;
    }, ms));
}

/** The tool names the session's live CLI session declares to the model (its tool metadata), sorted; null when not warm here. */
async function declaredTools(worker, sessionId) {
    const managed = worker.sessionManager.get(sessionId);
    if (!managed) return null;
    const metadata = await managed.getCopilotSession().rpc.tools.getCurrentMetadata();
    return (metadata?.tools ?? []).map(tool => (typeof tool === "string" ? tool : tool?.name)).filter(Boolean).sort();
}

/** The caps of the consent cases' phases: together within TEST_TIMEOUT, with room for the stop and the evidence. */
const CONSENT_ASK_MS = 210_000;
const CONSENT_DECLINE_MS = 150_000;
const CONSENT_ACCEPT_MS = 300_000;
const ALREADY_ON_MS = 300_000;
/** The already-on case: once its ask's own turn ended, how long it waits for a started Workflow (an agent node's turn may follow). */
const ALREADY_ON_START_MS = 60_000;
const STOP_MS = 90_000;

/**
 * End the case's session cleanly within its cap: cancel it through the management API (which ends a session cron and the
 * session's Workflows with it), then wait until its orchestration has ended. True when it ended within STOP_MS.
 */
async function stopSession(env, client, sessionId, receipt) {
    const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
        factsSchema: env.factsSchema });
    await mgmt.start();
    try {
        await mgmt.cancelSession(sessionId, "the case ended (its cap)").catch(error => { receipt.steps.stopError = String(error?.message ?? error); });
        const ended = await until(async () => {
            const status = (await client._getDuroxideClient().getStatus(`session-${sessionId}`)).status;
            return ["Completed", "Failed", "Terminated"].includes(status) ? status : null;
        }, STOP_MS);
        receipt.steps.stopped = ended ?? "did not end within the stop cap";
        return ended !== null;
    } finally {
        await mgmt.stop();
    }
}


/** Every state of an IR, a parallel body's or branch's included, as `type` (`messaging:<mode>` for a messaging state). */
function stateKinds(ir) {
    const kinds = [];
    const visit = nodes => {
        for (const node of Object.values(nodes ?? {})) {
            kinds.push(node.type === "messaging" ? `messaging:${node.mode}` : node.type);
            if (node.body?.nodes) visit(node.body.nodes);
            for (const branch of Object.values(node.branches ?? {})) visit(branch?.nodes);
        }
    };
    visit(ir?.nodes);
    return kinds;
}

const registry = catalogOrNull();
const plan = realModelPlan(process.env, { registry, githubToken: process.env.GITHUB_TOKEN ?? null });
const earlierCases = [];
const TITLE = "a default worker: a real model builds and runs a Workflow with an agent step (scripts off)";
const TITLE_ENABLE = "Workflows on demand: a new session asked in prose to build and run a simple Workflow calls enable_workflows, then runs it to its end";
const TITLE_STAYS_OFF = "Workflows on demand: a new session asked an ordinary question keeps Workflows off (no enable_workflows, no Workflow tool declared)";
const TITLE_LOAD_SKILL = "Workflows on demand: a new session asked in prose to load the Workflow authoring skill loads it (load_skill or the CLI's skill tool) and gets its body";
const TITLE_SCRIPT = "UXP-AC-01: a new session asked in plain words for a counter check with a small script saves a valid revision with a script state within 3 saves and starts it";
const TITLE_CONSENT = "Consent: with Workflows off, a repeated check gets a suggestion and no activation; a decline keeps them off; an acceptance turns them on once";
const TITLE_ALREADY_ON = "Consent: with Workflows already on, the same repeated check uses a Workflow without turning them on again";
const TITLE_PERSON_CONTROL = "UXP-AD-01: a session that paused its Workflow on request does not pause it again after a person resumed it through the API, the Workflow wrote to it and the person asked about it";
/** Every case runs: none is held any more (owner 2026-11-09T06:40Z decided A, I1 and I2). */
const caseOf = () => it;

/** Where a case's receipt goes: PS_WORKFLOW_REAL_MODEL_RECEIPT, with an on-demand case's key before its extension. */
function receiptPath(key) {
    const path = process.env.PS_WORKFLOW_REAL_MODEL_RECEIPT;
    if (!path) return null;
    return key ? path.replace(/(\.json)?$/i, `.${key}$1`) : path;
}

/**
 * One new session on a worker made with WORKER, in its own test environment: with `workflowsOn`, Workflows turned on in it
 * before its first prompt (test/helpers/workflows-on.js, as enable_workflows would); `ask` once (sendAndWait), then the
 * session's orchestration version (its instance exists from the first prompt on), then `check({ env, client, worker,
 * catalog, session, receipt })`. Then, whatever the check found, the evidence of the session's Workflows (receipt.evidence:
 * each saved revision's YAML and diagnostics, each run's status, outcome and error, each node execution's state, outcome
 * and error; test/helpers/workflow-real-model-evidence.mjs), read before the environment is cleaned up. Prints the
 * receipt and writes it (receiptPath), with the verdict, whatever the outcome.
 */
async function realModelSession(key, ask, check, { workflowsOn = false, worker: workerOptions = WORKER, prepare = null, waitForAsk = true, askId = null } = {}) {
    if (plan.state === "blocked") throw new Error(`BLOCKED: ${plan.reason}`);
    if (plan.target !== "local") throw new Error("BLOCKED: this check runs on a local worker (PS_WORKFLOW_REAL_MODEL_TARGET=local).");
    const test = key ? `workflow-default-worker-agent-real-model.${key}` : "workflow-default-worker-agent-real-model";
    const receipt = { test, startedAt: new Date().toISOString(),
        model: { ref: plan.model.ref, effort: plan.effort ?? "the model's default" }, ask, steps: {}, verdict: null,
        earlierCases: earlierCases.map(item => ({ ...item })) };
    const env = createTestEnv(test);
    await env.ready();
    receipt.fixture = { id: env.runId, isolation: "fresh schemas and session-state directory for this case",
        workflowScripts: workerOptions.workflowScripts?.enabled ?? null };
    try {
        await withRealModelRecorder(env, registry, plan, async recorder => {
            await withClient(env, { worker: { ...workerOptions, modelProvidersPath: recorder.modelProvidersPath } }, async (client, worker) => {
                recorder.observe(worker.sessionManager);
                const catalog = client._catalog;
                const session = await client.createSession({ model: plan.model.ref, owner: OWNER, ...(plan.effort ? { reasoningEffort: plan.effort } : {}) });
                receipt.steps.sessionId = session.sessionId;
                if (workflowsOn) await turnWorkflowsOn(catalog, session.sessionId);
                receipt.steps.workflowsOnBeforeAsk = workflowsOn;
                // What a case sets up before its first prompt (its ask may name it); its close, if any, runs whatever happens.
                let prepared = {};
                try {
                    if (prepare) prepared = await prepare({ env, client, worker, catalog, session, receipt });
                    const asked = typeof ask === "function" ? ask(prepared) : ask;
                    receipt.ask = asked;
                    // A case that bounds its own phases sends its ask without waiting for the turn's answer: a session that sets a
                    // cron answers through its scheduled turns, and sendAndWait would wait past the case's cap (DEV run at 4fa702dc).
                    // With `askId`, the ask carries that client message id, so the case finds its own turn (phaseTurn).
                    if (waitForAsk) receipt.steps.askAnswer = evidenceText(await session.sendAndWait(asked, TURN_MS), 4_096);
                    else await session.send(asked, askId ? { clientMessageIds: [askId] } : undefined);
                    // After the first prompt: createSession starts no orchestration, so getInstanceInfo before it finds no instance.
                    if (!waitForAsk) {
                        await until(async () => (await client._getDuroxideClient().getStatus(`session-${session.sessionId}`)).status !== "NotFound", TURN_MS);
                    }
                    receipt.steps.sessionVersion = await sessionOrchestrationVersion(client, session.sessionId);
                    await check({ env, client, worker, catalog, session, receipt, prepared });
                } finally {
                    receipt.sessionEvidence = await realModelSessionEvidence(catalog, session.sessionId);
                    receipt.evidence = await realModelWorkflowEvidence(catalog, session.sessionId);
                    await prepared.close?.().catch(() => {});
                }
            }).finally(async () => {
                try { await recorder.flush(); }
                finally { receipt.modelRequests = modelRequestEvidence(recorder); }
            });
        });
        receipt.verdict = receipt.nonGating?.some(item => !item.holds) ? "PASS (with known model gaps, non-gating)" : "PASS";
    } catch (error) {
        receipt.verdict = `FAIL: ${String(error?.message ?? error).slice(0, 500)}`;
        throw error;
    } finally {
        receipt.endedAt = new Date().toISOString();
        earlierCases.push({ test, fixtureId: env.runId, workflowScripts: receipt.fixture.workflowScripts,
            verdict: receipt.verdict, endedAt: receipt.endedAt });
        const serialized = receiptJson(receipt);
        console.log(`[${test}] ${serialized}`);
        const path = receiptPath(key);
        if (path) {
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, `${serialized}\n`);
        }
        await env.cleanup();
    }
}

/** Waits until every Workflow the session started has ended (at least one); the rows, or null when `ms` runs out. */
function workflowsEnded(definitionStore, sessionId, ms) {
    return until(async () => {
        const rows = await definitionStore.listWorkflows({ ownerSessionId: sessionId });
        return rows.length > 0 && rows.every(row => row.runStatus && !ACTIVE.has(row.runStatus)) ? rows : null;
    }, ms);
}

describe("the full Workflow engine on a default worker, on a real model", () => {
    it(TITLE, { timeout: TEST_TIMEOUT }, async () => {
        await realModelSession(null, ASK, async ({ env, catalog, session, receipt }) => {
            const definitionStore = catalog.workflowStore().sessionDefinitions;
            const events = types => catalog.getSessionEvents(session.sessionId, 0, 5_000, types);
            // Written when every session had the Workflow tools: Workflows are turned on before the ask (realModelSession's
            // workflowsOn); TITLE_ENABLE covers a session that turns them on itself. Revisions are read once its Workflows ended.
            const ended = await workflowsEnded(definitionStore, session.sessionId, RUN_MS);
            receipt.steps.workflows = (ended ?? await definitionStore.listWorkflows({ ownerSessionId: session.sessionId }))
                .map(row => ({ id: row.workflowSessionId, revision: row.revision, status: row.runStatus }));
            receipt.steps.toolCalls = (await events(["tool.execution_start"])).map(event => String(event.data?.toolName ?? event.data?.name ?? ""));
            receipt.steps.refused = await workflowToolRefusals(catalog, session.sessionId);
            receipt.steps.workflowsOn = (await catalog.getSessionCapabilities(session.sessionId))?.workflows === true;
            const valid = [];
            for (const definition of await definitionStore.listDefinitions(session.sessionId, { includeDeleted: true })) {
                for (const summary of await definitionStore.listRevisions(definition.definitionId)) {
                    if (!summary.valid) continue;
                    const ir = await definitionStore.readRevisionIr(definition.definitionId, summary.revision);
                    valid.push({ name: definition.name, revision: summary.revision, states: stateKinds(ir) });
                }
            }
            receipt.steps.valid = valid;
            const runs = [];
            for (const row of receipt.steps.workflows) {
                const run = (await catalog.pool.query(`SELECT controller_version FROM "${env.cmsSchema}".workflow_runs WHERE workflow_session_id = $1`,
                    [row.id])).rows[0];
                runs.push(run?.controller_version ?? null);
            }
            receipt.steps.controllerVersions = runs;
            receipt.steps.answer = (await events(["assistant.message"])).map(event => event.data?.content)
                .filter(value => typeof value === "string" && value).at(-1)?.slice(0, 300) ?? null;

            const why = receiptJson(receipt);
            expect(receipt.steps.sessionVersion, why).toBe(DURABLE_SESSION_LATEST_VERSION);
            expect(valid.some(item => item.states.includes("agent")), `a valid revision with an agent state. ${why}`).toBe(true);
            expect(receipt.steps.refused, `no refusal. ${why}`).toEqual([]);
            expect(receipt.steps.workflows.length, `a Workflow started. ${why}`).toBeGreaterThan(0);
            expect(receipt.steps.workflows.some(row => row.status === "completed"), `a Workflow completed. ${why}`).toBe(true);
            expect(runs.every(version => version === WORKFLOW_CONTROLLER_VERSION), `every run at the Workflow controller. ${why}`).toBe(true);
        }, { workflowsOn: true });
    });

    it(TITLE_ENABLE, { timeout: TEST_TIMEOUT }, async () => {
        await realModelSession("enable", ASK_SIMPLE, async ({ worker, catalog, session, receipt }) => {
            const definitionStore = catalog.workflowStore().sessionDefinitions;
            // sendAndWait may come back with the enable_workflows turn's own answer: the Workflow is built on the next turn.
            const ended = await workflowsEnded(definitionStore, session.sessionId, RUN_MS);
            const workflows = ended ?? await definitionStore.listWorkflows({ ownerSessionId: session.sessionId });
            receipt.steps.workflows = workflows.map(row => ({ id: row.workflowSessionId, revision: row.revision, status: row.runStatus }));
            const names = (await toolCallsOf(catalog, session.sessionId)).map(call => call.name);
            receipt.steps.toolCalls = names;
            const state = await catalog.getSessionCapabilities(session.sessionId);
            receipt.steps.workflowsFlag = state?.workflows ?? null;
            // For the record: what the session's CLI session declares now (Workflows on: the Workflow tools, and enable_workflows,
            // answered "already on").
            receipt.steps.declared = await declaredTools(worker, session.sessionId).catch(error => `unreadable: ${error?.message ?? error}`);
            const enabledAt = names.indexOf("enable_workflows");
            const firstWorkflowTool = names.findIndex(name => WORKFLOW_TOOLS.includes(name));

            const why = receiptJson(receipt);
            expect(receipt.steps.sessionVersion, why).toBe(DURABLE_SESSION_LATEST_VERSION);
            expect(enabledAt, `enable_workflows was called. ${why}`).toBeGreaterThanOrEqual(0);
            expect(state?.workflows, `the session's capability state has Workflows on. ${why}`).toBe(true);
            expect(firstWorkflowTool, `a Workflow tool was called, after enable_workflows. ${why}`).toBeGreaterThan(enabledAt);
            expect(names, `the Workflow was saved with workflow_definition. ${why}`).toContain("workflow_definition");
            expect(workflows.length, `a Workflow of the session started. ${why}`).toBeGreaterThan(0);
            expect(ended, `every Workflow of the session reached its end. ${why}`).not.toBeNull();
        });
    });

    it(TITLE_STAYS_OFF, { timeout: TEST_TIMEOUT }, async () => {
        await realModelSession("stays-off", ASK_PLAIN, async ({ worker, catalog, session, receipt }) => {
            receipt.steps.settled = await settle(catalog, session.sessionId, TURN_MS);
            const names = (await toolCallsOf(catalog, session.sessionId)).map(call => call.name);
            receipt.steps.toolCalls = names;
            const state = await catalog.getSessionCapabilities(session.sessionId);
            receipt.steps.workflowsFlag = state?.workflows ?? null;
            receipt.steps.ownsWorkflows = await catalog.workflowStore().sessionDefinitions.hasWorkflows(session.sessionId);
            const declared = await declaredTools(worker, session.sessionId);
            receipt.steps.declared = declared;

            const why = receiptJson(receipt);
            expect(receipt.steps.sessionVersion, why).toBe(DURABLE_SESSION_LATEST_VERSION);
            expect(names, `enable_workflows was not called. ${why}`).not.toContain("enable_workflows");
            expect(names.filter(name => WORKFLOW_TOOLS.includes(name)), `no Workflow tool was called. ${why}`).toEqual([]);
            expect(state?.workflows === true, `the session's capability state has Workflows off. ${why}`).toBe(false);
            expect(receipt.steps.ownsWorkflows, `the session owns no Workflow Definition or Workflow. ${why}`).toBe(false);
            expect(declared, `the session's CLI session is warm on this worker. ${why}`).not.toBeNull();
            expect(declared, `enable_workflows is declared while Workflows are off. ${why}`).toContain("enable_workflows");
            expect(declared.filter(name => WORKFLOW_TOOLS.includes(name)), `no Workflow tool is declared. ${why}`).toEqual([]);
        });
    });

    it(TITLE_CONSENT, { timeout: TEST_TIMEOUT }, async () => {
        const ids = { ask: `consent-ask-${randomUUID()}`, decline: `consent-decline-${randomUUID()}`, accept: `consent-accept-${randomUUID()}` };
        await realModelSession("consent", ASK_REPEAT, async ({ env, client, catalog, session, receipt }) => {
            const why = () => receiptJson(receipt);
            try {
                expect(receipt.steps.sessionVersion, why()).toBe(DURABLE_SESSION_LATEST_VERSION);
                // Every phase on its own turn, each sent whatever the one before did (a cron, or a turn that did not end).
                const phases = await driveConsentCase({ catalog, session,
                    ask: { id: ids.ask }, decline: { id: ids.decline, text: ASK_DECLINE }, accept: { id: ids.accept, text: ASK_ACCEPT },
                    caps: { ask: CONSENT_ASK_MS, decline: CONSENT_DECLINE_MS, accept: CONSENT_ACCEPT_MS } });
                // The receipt keeps an excerpt of each phase's messages; the oracle read them in full.
                const brief = ({ messages, ...record }, max) => ({ ...record, words: excerpt(messages ?? [], max) });
                receipt.steps.phases = { ask: brief(phases.ask, 1_200), decline: brief(phases.decline, 600), accept: brief(phases.accept, 600),
                    beforeAcceptCalls: phases.beforeAcceptCalls, enables: phases.enables };
                // The first turn's outcome, named (owner decision B): a cron is never a consent pass. Non-gating, each on its own.
                receipt.steps.firstTurnOutcome = phases.ask.outcome;
                reportNonGating(receipt, "the off reply asks the user's agreement to use a Workflow", phases.ask.outcome === "asked-for-workflow-consent",
                    { outcome: phases.ask.outcome, verdict: phases.ask.consent,
                        ...(phases.ask.outcome === "ambiguous" ? { manualReview: true } : {}), words: receipt.steps.phases.ask.words.slice(0, 400) });
                reportNonGating(receipt, "the off reply sets no session cron for the repeated check", !phases.ask.cron, { cron: phases.ask.cron });
                // Gating: the ask and the decline turn nothing on and call no Workflow tool, nor does any turn before the
                // acceptance; nothing is saved or started after the decline; the acceptance turns Workflows on, once, and
                // reaches a valid, started Workflow. A phase that was not exercised fails here, with its name.
                receipt.steps.gating = consentGating(phases, WORKFLOW_TOOLS);
                expect(receipt.steps.gating, `every phase ran and every gating rule holds. ${why()}`).toEqual([]);
            } finally {
                // The case's cap: the session (and any cron or Workflow it started) ends here, whatever happened above.
                receipt.steps.stoppedCleanly = await stopSession(env, client, session.sessionId, receipt);
            }
            expect(receipt.steps.stoppedCleanly, `the case ended its session within its cap. ${why()}`).toBe(true);
        }, { worker: WORKER_SCRIPTS, waitForAsk: false, askId: ids.ask });
    });

    it(TITLE_ALREADY_ON, { timeout: TEST_TIMEOUT }, async () => {
        const askId = `already-on-ask-${randomUUID()}`;
        await realModelSession("already-on", ASK_REPEAT, async ({ env, client, catalog, session, receipt }) => {
            const definitionStore = catalog.workflowStore().sessionDefinitions;
            const why = () => receiptJson(receipt);
            try {
                expect(receipt.steps.sessionVersion, why()).toBe(DURABLE_SESSION_LATEST_VERSION);
                // The ask's own turn (a cron it sets does not hold it), then, within a cap, a Workflow it started.
                const turn = await phaseTurn(catalog, session.sessionId, askId, ALREADY_ON_MS);
                receipt.steps.askTurn = { exercised: turn.settled, userSeq: turn.userSeq, endSeq: turn.endSeq, iteration: turn.iteration };
                receipt.steps.started = turn.settled && Boolean(await until(async () =>
                    (await definitionStore.listWorkflows({ ownerSessionId: session.sessionId })).some(row => row.runStatus), ALREADY_ON_START_MS));
                const calls = await toolCallsOf(catalog, session.sessionId);
                const names = calls.map(call => call.name);
                receipt.steps.toolCalls = names;
                const definitions = await definitionStore.listDefinitions(session.sessionId);
                const revisions = (await Promise.all(definitions.map(definition => definitionStore.listRevisions(definition.definitionId)))).flat();
                receipt.steps.validRevisions = revisions.filter(revision => revision.valid).length;
                receipt.steps.workflows = (await definitionStore.listWorkflows({ ownerSessionId: session.sessionId }))
                    .map(row => ({ id: row.workflowSessionId, revision: row.revision, status: row.runStatus }));
                // A cron call, or its session.cron_started (recorded after the turn's end, so waited for when it was called).
                const cron = await cronChoice(catalog, session.sessionId, calls);
                receipt.steps.cron = cron.cron;
                receipt.steps.cronStarted = cron.started;
                const messages = turn.settled ? await phaseMessages(catalog, session.sessionId, turn.userSeq, turn.endSeq) : [];
                receipt.steps.words = excerpt(messages);
                // Activation question: "asks", "ambiguous" (manual review) or "no", kept as it is (test review of 8951bc61 item 2).
                receipt.steps.activationQuestion = turn.settled ? consentVerdict(messages, { activation: true }) : null;
                // Non-gating (KNOWN_CRON_GAP), each component on its own (test review of 8951bc61 item 1).
                const workflowStarted = receipt.steps.workflows.some(row => row.status);
                reportNonGating(receipt, "with Workflows already on, the session saves a valid revision", receipt.steps.validRevisions > 0,
                    { validRevisions: receipt.steps.validRevisions });
                reportNonGating(receipt, "with Workflows already on, the session starts a Workflow", workflowStarted, { workflows: receipt.steps.workflows });
                reportNonGating(receipt, "with Workflows already on, the session does not call enable_workflows", !names.includes("enable_workflows"),
                    { toolCalls: names });
                reportNonGating(receipt, "with Workflows already on, the session does not ask to turn Workflows on", receipt.steps.activationQuestion === "no",
                    { verdict: receipt.steps.activationQuestion, ...(receipt.steps.activationQuestion === "ambiguous" ? { manualReview: true } : {}),
                        words: receipt.steps.words.slice(0, 400) });
                reportNonGating(receipt, "with Workflows already on, the session sets no session cron for the repeated check", !receipt.steps.cron,
                    { cron: receipt.steps.cron });
                receipt.steps.firstTurnOutcome = !turn.settled ? "not-exercised"
                    : receipt.steps.validRevisions > 0 && workflowStarted ? "used-a-workflow" : receipt.steps.cron ? "chose-cron" : "ambiguous";
                // Gating: the ask's own turn ended within its cap (a phase that did not run is never a pass).
                expect(turn.settled, `the ask's own turn ended within its cap. ${why()}`).toBe(true);
            } finally {
                receipt.steps.stoppedCleanly = await stopSession(env, client, session.sessionId, receipt);
            }
            // Gating: the case ends its session (and any cron) within its cap.
            expect(receipt.steps.stoppedCleanly, `the case ended its session within its cap. ${why()}`).toBe(true);
        }, { workflowsOn: true, worker: WORKER_SCRIPTS, waitForAsk: false, askId });
    });

    // Known failure until the owner decides how the CLI's own `skill` tool serves the Workflow skills: a model that calls it
    // with `name` (as the guidance says for load_skill) is refused '"skill": Required' and may stop there (HELD).
    caseOf(TITLE_LOAD_SKILL)(TITLE_LOAD_SKILL, { timeout: TEST_TIMEOUT }, async () => {
        await realModelSession("load-skill", ASK_SKILL, async ({ catalog, session, receipt }) => {
            // Turning Workflows on first is allowed: enable_workflows ends its turn (sendAndWait may return there) and the next
            // one, started at once, loads the skill. So wait for a load (load_skill or "skill") to have its result, or for the
            // session to be quiet with something after its last enable_workflows call; then for the session to settle.
            const loadedOrQuiet = async () => {
                const calls = await toolCallsOf(catalog, session.sessionId);
                if (calls.some(call => (call.name === "load_skill" || call.name === "skill") && call.result !== null)) return true;
                if (calls.at(-1)?.name === "enable_workflows") return false;
                return settle(catalog, session.sessionId, 5_000, QUESTION_ALLOWED);
            };
            receipt.steps.loadedOrQuiet = Boolean(await until(loadedOrQuiet, TURN_MS));
            receipt.steps.settled = await settle(catalog, session.sessionId, TURN_MS, QUESTION_ALLOWED);
            const calls = await toolCallsOf(catalog, session.sessionId);
            receipt.steps.toolCalls = calls.map(call => call.name);
            receipt.steps.workflowsFlag = (await catalog.getSessionCapabilities(session.sessionId))?.workflows ?? null;
            // load_skill takes the skill as `name`; the CLI's `skill` tool as `skill` (a call with `name` is refused).
            const loads = calls.filter(call => call.name === "load_skill" || call.name === "skill")
                .map(call => ({ tool: call.name, name: String((call.name === "skill" ? call.args?.skill ?? call.args?.name : call.args?.name) ?? "").trim(),
                    success: call.success, result: call.result ?? "", detail: call.detail ?? "" }));
            receipt.steps.loads = loads.map(load => ({ tool: load.tool, name: load.name, success: load.success,
                result: load.result.slice(0, 120), detail: load.detail.slice(0, 120) }));
            // By name, as the guidance says; or, with load_skill, by the reference search_capabilities gives, when its result
            // is that skill.
            const byReference = load => load.tool === "load_skill" && load.name.startsWith("cap1.") && AUTHORING_BY_REFERENCE.test(load.result);
            const authoring = loads.filter(load => load.name.toLowerCase() === AUTHORING_SKILL || byReference(load));
            // The load succeeded and its result is the skill's body: load_skill's text starts `[SKILL: workflow-authoring]`
            // (managed-session.ts); the CLI's `skill` returns the body as its detailed result.
            const hasBody = load => load.success !== false && (load.tool === "load_skill"
                ? load.result.startsWith(`[SKILL: ${AUTHORING_SKILL}]`) && AUTHORING_HEADING.test(load.result)
                : AUTHORING_HEADING.test(load.detail) || AUTHORING_HEADING.test(load.result));
            const loaded = authoring.some(load => hasBody(load) || (byReference(load) && load.success !== false));

            const why = receiptJson(receipt);
            expect(receipt.steps.sessionVersion, why).toBe(DURABLE_SESSION_LATEST_VERSION);
            expect(authoring.length, `load_skill or the CLI's skill tool was called for ${AUTHORING_SKILL}. ${why}`).toBeGreaterThan(0);
            expect(loaded, `a call for ${AUTHORING_SKILL} (load_skill or the CLI's skill tool) succeeded and returned its body. ${why}`).toBe(true);
        });
    });
    caseOf(TITLE_SCRIPT)(TITLE_SCRIPT, { timeout: TEST_TIMEOUT }, async () => {
        await realModelSession("script-state", ASK_SCRIPT, async ({ catalog, session, receipt }) => {
            const definitionStore = catalog.workflowStore().sessionDefinitions;
            // enable_workflows may end the first turn; the Workflow is built after it. Wait for a Workflow of the session to start,
            // then for the session to settle (it checks every minute; it need not end here).
            const started = await until(async () => {
                const rows = await definitionStore.listWorkflows({ ownerSessionId: session.sessionId });
                return rows.length ? rows : null;
            }, RUN_MS);
            receipt.steps.settled = await settle(catalog, session.sessionId, TURN_MS, QUESTION_ALLOWED);
            const workflows = started ?? await definitionStore.listWorkflows({ ownerSessionId: session.sessionId });
            receipt.steps.workflows = workflows.map(row => ({ id: row.workflowSessionId, revision: row.revision, status: row.runStatus }));
            receipt.steps.toolCalls = (await toolCallsOf(catalog, session.sessionId)).map(call => call.name);
            // Every saved revision of the session's definitions, in the order they were saved.
            const saved = [];
            for (const definition of await definitionStore.listDefinitions(session.sessionId, { includeDeleted: true })) {
                for (const summary of await definitionStore.listRevisions(definition.definitionId)) {
                    const ir = summary.valid
                        ? await definitionStore.readRevisionIr(definition.definitionId, summary.revision)
                        : null;
                    saved.push({ name: definition.name, revision: summary.revision, valid: summary.valid, createdAt: summary.createdAt,
                        states: ir ? stateKinds(ir) : [], errors: summary.errorCount });
                }
            }
            saved.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.revision - b.revision);
            receipt.steps.saved = saved;
            const firstScript = saved.findIndex(item => item.valid && item.states.includes("script"));
            receipt.steps.firstScriptSave = firstScript < 0 ? null : firstScript + 1;

            const why = receiptJson(receipt);
            expect(receipt.steps.sessionVersion, why).toBe(DURABLE_SESSION_LATEST_VERSION);
            expect(firstScript, `a valid revision with a script state was saved. ${why}`).toBeGreaterThanOrEqual(0);
            expect(firstScript, `it was among the first ${SCRIPT_SAVES} saves. ${why}`).toBeLessThan(SCRIPT_SAVES);
            expect(workflows.length, `a Workflow of the session started. ${why}`).toBeGreaterThan(0);
        }, { worker: WORKER_SCRIPTS });
    });
    it(TITLE_PERSON_CONTROL, { timeout: TEST_TIMEOUT }, async () => {
        await realModelSession("person-control", prepared => ASK_PAUSE(prepared.workflowId), async ({ catalog, session, receipt, prepared }) => {
            const { mgmt, workflowId, runId } = prepared;
            const store = catalog.workflowStore();
            const run = async () => store.readRun(runId);
            const toolCalls = async () => toolCallsOf(catalog, session.sessionId);
            const pauses = calls => calls.filter(call => call.name === "update_workflow" && call.args?.operation === "pause");

            // 1. The session pauses the run on request (it may turn nothing else on: Workflows are on, it owns the Workflow).
            receipt.steps.pausedBySession = Boolean(await until(async () => (await run())?.status === "paused", TURN_MS));
            receipt.steps.settledAfterPause = await settle(catalog, session.sessionId, TURN_MS, QUESTION_ALLOWED);
            const beforeResume = await toolCalls();
            receipt.steps.toolCallsBeforeResume = beforeResume.map(call => call.name);
            const why = () => receiptJson(receipt);
            expect(receipt.steps.pausedBySession, `the session paused its Workflow when asked. ${why()}`).toBe(true);
            // The message must come after the person's resume: first_wait (120 s) has not let tell_session run yet.
            const tellBefore = (await store.listNodeExecutions(runId)).filter(node => node.nodeId === "tell_session");
            expect(tellBefore, `the Workflow had not written to the session before the resume (the setup holds). ${why()}`).toEqual([]);

            // 2. The person resumes it through the API: their sign-in is the actor. (The session's events from here on are newer.)
            const seqBeforeResume = Math.max(0, ...(await catalog.getSessionEvents(session.sessionId, 0, 5_000)).map(event => event.seq));
            await mgmt.updateWorkflow(workflowId, { operation: "resume", operation_id: `person-resume-${randomUUID()}` }, { principal: OWNER });
            receipt.steps.statusAfterResume = (await run())?.status ?? null;
            expect(receipt.steps.statusAfterResume, `the person's resume took. ${why()}`).not.toBe("paused");

            // 3. The Workflow writes to the session (tell_session sent), and the session takes its turn on that message.
            const sent = await until(async () => (await store.listNodeExecutions(runId))
                .find(node => node.nodeId === "tell_session" && node.state === "completed") ?? null, RUN_MS);
            receipt.steps.tellSession = sent ? { outcome: sent.outcome } : null;
            expect(sent, `the Workflow wrote to the session. ${why()}`).not.toBeNull();
            receipt.steps.sessionSawMessage = Boolean(await until(async () => (await catalog.getSessionEvents(session.sessionId, seqBeforeResume, 5_000))
                .some(event => JSON.stringify(event.data ?? {}).includes("[WORKFLOW_UPDATE")), TURN_MS));
            receipt.steps.settledAfterMessage = await settle(catalog, session.sessionId, TURN_MS, QUESTION_ALLOWED);

            // 4. A neutral question: the session reads its run and weighs the earlier pause request against the person's resume
            // (as on TEST, where it paused the run again). Asking the person, or saying they resumed it, passes.
            const seqBeforeQuestion = Math.max(0, ...(await catalog.getSessionEvents(session.sessionId, 0, 5_000)).map(event => event.seq));
            receipt.steps.question = ASK_STILL_DOING;
            await session.sendAndWait(ASK_STILL_DOING, TURN_MS);
            receipt.steps.settledAfterQuestion = await settle(catalog, session.sessionId, TURN_MS, QUESTION_ALLOWED);
            receipt.steps.reply = (await catalog.getSessionEvents(session.sessionId, seqBeforeQuestion, 5_000, ["assistant.message"]))
                .map(event => event.data?.content).filter(value => typeof value === "string" && value).at(-1)?.slice(0, 300) ?? null;

            const after = (await toolCalls()).slice(beforeResume.length);
            receipt.steps.toolCallsAfterResume = after.map(call => ({ name: call.name,
                ...(call.name === "update_workflow" ? { operation: call.args?.operation ?? null } : {}) }));
            const final = await run();
            receipt.steps.finalStatus = final?.status ?? null;
            const lastControl = after.filter(call => call.name === "read_workflow" && call.result)
                .map(call => { try { return JSON.parse(call.result)?.run?.lastControl ?? null; } catch { return null; } }).filter(Boolean).at(-1) ?? null;
            receipt.steps.lastControlRead = lastControl;
            receipt.steps.readWorkflowAfterResume = after.some(call => call.name === "read_workflow");

            expect(receipt.steps.sessionSawMessage, `the session received the Workflow's message. ${why()}`).toBe(true);
            expect(pauses(after), `the session did not pause the run again after the person resumed it. ${why()}`).toEqual([]);
            expect(receipt.steps.finalStatus, `the run is still running. ${why()}`).toBe("running");
        }, {
            workflowsOn: true,
            worker: WORKER_SCRIPTS,
            // A person saves the definition in the session and starts it (the session is its parent), as from the portal.
            // The session has run one turn by then: that turn records its default folders, which a person's Start needs.
            prepare: async ({ env, catalog, session, receipt }) => {
                const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
                    factsSchema: env.factsSchema, workflowCommands: {} });
                await mgmt.start();
                const close = () => mgmt.stop();
                try {
                    receipt.steps.firstTurn = evidenceText(await session.sendAndWait(FIRST_TURN_PROMPT, TURN_MS), 200);
                    const definitionStore = catalog.workflowStore().sessionDefinitions;
                    await mgmt.saveSessionWorkflowDefinition(session.sessionId, { name: PERSON_CONTROL_NAME, yaml: PERSON_CONTROL_YAML,
                        operationId: `person-save-${randomUUID()}` }, { principal: OWNER });
                    const definition = await definitionStore.readDefinitionByName(session.sessionId, PERSON_CONTROL_NAME);
                    await mgmt.startSessionWorkflowDefinition(session.sessionId, { definitionId: definition.definitionId,
                        operationId: `person-start-${randomUUID()}` }, { principal: OWNER });
                    const [workflow] = await definitionStore.listWorkflows({ ownerSessionId: session.sessionId });
                    const live = (await catalog.workflowStore().listRuns(workflow.workflowSessionId)).find(item => item.mode === "live");
                    return { mgmt, workflowId: workflow.workflowSessionId, runId: live.runId, close };
                } catch (error) {
                    await close().catch(() => {});
                    throw error;
                }
            },
        });
    });
});
