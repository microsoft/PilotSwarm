// Phase 3 I7 (design §7.2; Unit 3D Task 13): "Re-run from here…" in a real browser over a mocked backend (page.route stubs
// over the shared stub server; no deployed stack, no model), on a desktop (1280 x 800) and a phone (390 x 844):
//   - the entry points: the failure banner, the Node panel and (desktop) the timeline in history;
//   - the sheet opens on the source revision; choosing the newer revision that fits reads the plan again for it; OQ1's
//     inherited tool grant is said;
//   - supply end to end: #2's timed-out provision step supplied as 'provisioned' with schema-guided fields (Fields | JSON),
//     Start off while Why is blank, Start's 422 problems inline, the same operation id for a repeat (N5) and a new one once the
//     output is edited, never an output or a note in a plan read's query (M6), then #3 shows its reused steps (✓ Reused), its
//     supplied step (✎ Supplied), the Log's supplied line, the timeline's hatched band and the Node panel's Reason;
//   - H1: Start waits for the plan of the choice shown: a plan read that fails keeps it off and sends nothing until Try again
//     reads that choice; plan reads answered out of order drop the late answer;
//   - the keyboard (Tab stays in the sheet, Escape closes it), the phone sheet's 16 px fields and 44 px targets, the reused
//     and supplied words at 4.5:1 in a dark and a light theme, and no page or console error.
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs (from packages/app/web, after build).
// PS_E2E_SHOT_DIR, when set, receives screenshots of each state for review.
import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { startStubServer } from "./stub-server.mjs";
import { collectConsoleErrors, collectPageErrors } from "./page-errors.mjs";
import { DIALOG_SIZES, SHELLS, dialogFontShift, dialogReach, expectDialogContract, expectPhoneFontShift } from "./dialog-reach.mjs";
import { openWorkflowPanel } from "./workflow-panel.mjs";

const AGENT_ID = "11111110-2222-3333-4444-555555555557";
const W1 = "d1111111-2222-3333-4444-555555555555";
const W2 = "d2222222-2222-3333-4444-555555555555";
const W3 = "d3333333-2222-3333-4444-555555555555";
const SHOTS = process.env.PS_E2E_SHOT_DIR || null;
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const now = Date.now();
const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const SESSION = { sessionId: AGENT_ID, title: "Cluster provisioner", status: "idle", model: "test:test-model", sharing: { allowed: true }, createdAt: now - 900_000, updatedAt: now - 60_000 };
const SESSION_ACTOR = { kind: "session", sessionId: AGENT_ID };
const PERSON_ACTOR = { kind: "user", provider: "dev", subject: "affan", display: "Affan Dar" };

const STATES = [
    { id: "validate", type: "script", runtime: "node", timeoutSeconds: 60, outcomes: ["ok"], next: { ok: "plan" } },
    { id: "plan", type: "script", runtime: "node", timeoutSeconds: 60, outcomes: ["ok"], next: { ok: "provision" } },
    { id: "provision", type: "script", runtime: "node", timeoutSeconds: 300, outcomes: ["provisioned", "failed"],
        next: { provisioned: "configure", failed: "failed" } },
    { id: "configure", type: "script", runtime: "node", timeoutSeconds: 60, outcomes: ["configured"], next: { configured: "done" } },
    { id: "done", type: "terminal", outcome: "succeeded" },
    { id: "failed", type: "terminal", outcome: "failed" },
];
const SCHEMA = { type: "object", required: ["resourceId", "objectId"], properties: { resourceId: { type: "string" }, objectId: { type: "string" } } };
const VISITS = { "nx-validate-1": "validate", "nx-plan-1": "plan", "nx-provision-1": "provision" };
const ORDER = ["nx-validate-1", "nx-plan-1", "nx-provision-1"];
const GOOD_ID = "/subscriptions/0000/resourceGroups/rg-pg/providers/Microsoft.DBforPostgreSQL/flexibleServers/pg1";
const BAD_ID = "rg-pg1";
const OBJECT_ID = "0f1e2d3c-aaaa";
const WHY = "Server pg1 finished provisioning in Azure after the timeout.";
const REV4_WARNING = "Revision 4 changes configure; it runs as revision 4 defines it.";
const PLAN_FAILED = "The plan could not be read just now.";
const BAD_GATEWAY = "console: Failed to load resource: the server responded with a status of 502 (Bad Gateway)";

async function shot(page, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false });
}

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

const row = (stateId, ordinal, extra = {}) => ({ nodeExecutionId: `nx-${stateId}-${ordinal}`, stateId, ordinal, state: "completed", outcome: "ok",
    resultKind: "business", winner: "controller", attempts: 0, kvRevision: 1, ...extra });

/** The re-run plan a server would give for `query` (rerun.ts › previewRerun's shape), from #2's visit it names. */
function planFor(query, decision = false) {
    const executionId = query.executionId ?? "nx-provision-1";
    const stateId = VISITS[executionId];
    const mode = query.mode ?? (executionId === "nx-provision-1" ? "run_again" : "continue");
    const target = query.revision ?? 3;
    const before = ORDER.slice(0, ORDER.indexOf(executionId)).map((id) => VISITS[id]);
    const supplyContract = stateId === "provision" && decision ? {
        outcomes: ["engineering", "uncertain"], outcomeOnly: true, outputSchemaName: null, resolvedOutputSchema: null,
        nextByOutcome: { engineering: { stateId: "configure", visit: 1 }, uncertain: { stateId: "failed", visit: 1 } },
    } : stateId === "provision" ? { outcomes: ["provisioned", "failed"], outputSchemaName: null, resolvedOutputSchema: SCHEMA,
        maxOutputBytes: 262_144, nextByOutcome: { provisioned: { stateId: "configure", visit: 1 }, failed: null } } : null;
    const outcome = mode === "supply" ? query.outcome ?? null : null;
    const next = outcome ? supplyContract?.nextByOutcome[outcome] ?? null : null;
    const supply = outcome ? { outcome, valid: next !== null, next,
        problems: next ? [] : [{ code: "no_route", stateId, visit: 1, message: `No route from ${stateId} for outcome '${outcome}'.` }] } : null;
    const warnings = [
        ...(target === 4 ? [{ code: "changed_step", stateId: "configure", message: REV4_WARNING }] : []),
        ...(outcome ? [{ code: "result_supplied", stateId, message: `${stateId} · visit 1 does not run. Its result is supplied as '${outcome}'.` }] : []),
    ];
    return {
        of: { workflowId: W2, runId: `run-${W2}`, revision: 3, status: "failed", number: 2 },
        from: { executionId, stateId, visit: 1, picked: query.executionId ? "requested" : "failed_visit" },
        mode, modesAvailable: stateId === "provision" ? ["run_again", "continue", "supply"] : ["run_again", "continue"],
        supplyContract, supply,
        revision: { target, source: 3, newestValid: 4, newestValidFits: true, newestValidProblem: null, fits: true, problems: [], changedReusedSteps: [] },
        reused: { visits: before.length, bytes: 120, steps: before.map((id) => ({ stateId: id, visits: 1 })), requests: [] },
        carried: { count: 0, contracts: [] },
        runs: { first: mode === "run_again" ? { stateId, visit: 1 } : next },
        dropped: [], warnings, allowed: true, blockedReason: null, grantSource: "inherited",
    };
}

/**
 * The session, its definition provision-cluster (revision 3 by the session, 4 by Affan Dar; #1 completed and #2 failed with
 * provision timed out, both on revision 3) and the routes, each recorded: plan reads (`plans`: their raw URLs and queries) and
 * Starts (`starts`). Start refuses a supplied resourceId that is not an ARM id with 422 RERUN_SUPPLIED_RESULT_INVALID and
 * its problems, and otherwise starts #3 (W3), a re-run that reused validate and plan and was supplied provision.
 * `rerunDone`: #3 is there from the start. `holdStart`: a promise each Start's answer waits for. `planFault`: a function of a
 * plan read's query giving what its answer waits for (`wait`, a promise) and whether it then fails with 502 (`fail`).
 */
async function routeRerun(page, { rerunDone = false, decision = false, rerunActive: active = false, rerunPaused = false, rerunFailed = null, tallStart = false, activeForSeconds = 7_380 } = {}) {
    // `rerunPaused`: #3 runs, paused (a person may resume and stop it).
    const rerunActive = active || rerunPaused;
    const revision = (number, actor) => ({ definitionId: "def-pc", revision: number, valid: true, semver: `1.${number - 1}.0`, yamlSha256: `y${number}`,
        irSha256: `ir${number}`, basedOn: number > 1 ? number - 1 : null, actor, imported: false, createdAt: iso(-800_000 + number * 60_000), errorCount: 0 });
    const state = {
        definition: {
            definitionId: "def-pc", ownerSessionId: AGENT_ID, name: "provision-cluster", source: "session", createdAt: iso(-800_000), updatedAt: iso(-500_000),
            deletedAt: null, currentRevision: 4, newestValidRevision: 4, revisions: [revision(3, SESSION_ACTOR), revision(4, PERSON_ACTOR)],
            workflows: [
                { workflowSessionId: W1, definitionId: "def-pc", revision: 3, runStatus: "completed", createdAt: iso(-400_000) },
                { workflowSessionId: W2, definitionId: "def-pc", revision: 3, runStatus: "failed", createdAt: iso(-300_000) },
            ],
        },
        rows: [
            { sessionId: W1, title: "Workflow: provision-cluster", status: "completed", sessionKind: "workflow", parentSessionId: AGENT_ID,
                createdAt: now - 400_000, updatedAt: now - 380_000 },
            { sessionId: W2, title: "Workflow: provision-cluster", status: "failed", sessionKind: "workflow", parentSessionId: AGENT_ID,
                createdAt: now - 300_000, updatedAt: now - 280_000 },
        ],
        plans: [], starts: [], receipts: new Map(), supplied: null, holdStart: null, planFault: null,
    };
    const start = (supplied) => {
        state.supplied = supplied;
        if (state.definition.workflows.some((item) => item.workflowSessionId === W3)) return;
        state.definition.workflows.push({ workflowSessionId: W3, definitionId: "def-pc", revision: 3, runStatus: rerunActive ? "running" : rerunFailed ? "failed" : "completed",
            createdAt: iso(-100_000) });
        state.rows.push({ sessionId: W3, title: "Workflow: provision-cluster", status: rerunActive ? "running" : rerunFailed ? "failed" : "completed", sessionKind: "workflow", parentSessionId: AGENT_ID,
            createdAt: now - 100_000, updatedAt: now - 90_000 });
    };
    if (rerunDone) start({ outcome: "provisioned", output: { resourceId: GOOD_ID, objectId: OBJECT_ID }, note: WHY });
    const graph = { revision: 3, initial: "validate", states: decision ? STATES.map(state => state.id === "provision"
        ? { id: state.id, type: "decision", question: { type: "choice", instructions: "Who owns this?", criteria: { engineering: "Engineering" } },
            next: { engineering: "configure", uncertain: "failed" } }
        : state) : STATES };
    // `tallStart`: a definition whose Start dialog is taller than a phone: twelve inputs and four agent nodes (each a Workflow
    // model row), as the owner's "feature-delivery-feedback-loop" (2026-11-29).
    if (tallStart) {
        const names = Array.from({ length: 12 }, (_, index) => `input${index + 1}`);
        graph.inputsSchema = { type: "object", required: names.slice(0, 4), properties: Object.fromEntries(names.map((name) => [name,
            { type: "string", description: `The ${name} the feedback loop reads, in a sentence long enough to wrap on a phone.` }])) };
        graph.states = [...graph.states, ...Array.from({ length: 4 }, (_, index) => ({ id: `review-${index + 1}`, type: "agent", prompt: "Review the change.",
            timeoutSeconds: 600, outcomes: ["ok"], next: { ok: "done" } }))];
    }
    const base = (id) => ({
        workflowId: id,
        definition: { state: "published", semver: "1.2.0", currentRevision: 1, publishedRevision: 1, publishedDefinitionHash: `h-${id}` },
        revision: { revision: 1, definitionHash: `h-${id}`, valid: true, irSha256: "ir", name: "provision-cluster", diagnostics: [] },
        graph,
    });
    const at = (seconds, from) => new Date(from + seconds * 1000).toISOString();
    const t2 = now - 300_000, t3 = now - 100_000;
    const models = {
        [W1]: () => ({ ...base(W1), runs: [{ runId: `run-${W1}`, mode: "live", status: "completed", revision: 3, outcome: "succeeded" }],
            run: { runId: `run-${W1}`, mode: "live", status: "completed", outcome: "succeeded", terminalState: "done", output: null, error: null,
                kvRevision: 1, kv: "{}", inputs: {}, nodeExecutions: [], inbox: [], outbox: [] } }),
        [W2]: () => ({ ...base(W2), runs: [{ runId: `run-${W2}`, mode: "live", status: "failed", revision: 3, outcome: null }],
            run: { runId: `run-${W2}`, mode: "live", status: "failed", outcome: null, terminalState: "provision", output: null,
                error: JSON.stringify({ code: "timed_out", message: "State 'provision' timed out after 300 s and has no route for it.",
                    details: { nodeExecutionId: "nx-provision-1" } }),
                kvRevision: 1, kv: "{}", inputs: { server: "pg1" },
                nodeExecutions: [
                    row("validate", 1, { enteredAt: at(1, t2), endedAt: at(2, t2), outputPreview: '{"ok":true}' }),
                    row("plan", 1, { predecessorId: "nx-validate-1", enteredAt: at(3, t2), endedAt: at(5, t2), outputPreview: '{"sku":"D4s"}' }),
                    row("provision", 1, { predecessorId: "nx-plan-1", enteredAt: at(6, t2), endedAt: at(306, t2), outcome: "timed_out",
                        ...(decision ? { outcome: "uncertain", resultKind: "business" } : { resultKind: "runtime_error" }), winner: "effect",
                        errorPreview: JSON.stringify({ code: "timed_out", message: "provision timed out after 300 s." }) }),
                ],
                inbox: [], outbox: [] },
            ...(state.supplied ? { reruns: [{ workflowId: W3, runId: `run-${W3}`, mode: "supply", fromExecutionId: "nx-provision-1", status: "completed",
                createdAt: iso(-100_000) }] } : {}) }),
        [W3]: () => {
            const supplied = state.supplied;
            // `rerunActive`: #3 still runs (configure), and a person may pause and stop it. `rerunFailed`: #3 failed at
            // configure, with that message.
            const ended = !rerunActive;
            if (rerunFailed) {
                return { ...base(W3), runs: [{ runId: `run-${W3}`, mode: "live", status: "failed", revision: 3, outcome: null }],
                    run: { runId: `run-${W3}`, mode: "live", status: "failed", outcome: null, terminalState: "configure", output: null,
                        error: JSON.stringify({ code: "SCRIPT_FAILED", message: rerunFailed, details: { nodeExecutionId: "nx-configure-1" } }),
                        kvRevision: 1, kv: "{}", inputs: { server: "pg1" },
                        rerunOf: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-provision-1", mode: "supply", stateId: "provision", visit: 1, revision: 3 },
                        nodeExecutions: [row("configure", 1, { predecessorId: "nx-provision-1", enteredAt: at(2, t3), endedAt: at(8, t3), state: "failed",
                            outcome: null, resultKind: "runtime_error", errorPreview: JSON.stringify({ code: "SCRIPT_FAILED", message: rerunFailed }) })],
                        inbox: [], outbox: [] } };
            }
            return { ...base(W3), runs: [{ runId: `run-${W3}`, mode: "live", status: ended ? "completed" : rerunPaused ? "paused" : "running", revision: 3, outcome: ended ? "succeeded" : null }],
                ...(ended ? {} : { personCommands: { operations: ["pause", "resume", "stop", "cancel"], viewer: { allowed: true, reason: null },
                    run: { runId: `run-${W3}`, stop: true } } }),
                run: { runId: `run-${W3}`, mode: "live", status: ended ? "completed" : rerunPaused ? "paused" : "running", outcome: ended ? "succeeded" : null,
                    terminalState: ended ? "done" : null, output: null, error: null,
                    kvRevision: 1, kv: "{}", inputs: { server: "pg1" },
                    rerunOf: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-provision-1", mode: "supply", stateId: "provision", visit: 1, revision: 3 },
                    nodeExecutions: [
                        row("validate", 1, { enteredAt: at(1, t2), endedAt: at(2, t2), outputPreview: '{"ok":true}',
                            reused: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-validate-1", reusedAt: at(0, t3) } }),
                        row("plan", 1, { predecessorId: "nx-validate-1", enteredAt: at(3, t2), endedAt: at(5, t2), outputPreview: '{"sku":"D4s"}',
                            reused: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-plan-1", reusedAt: at(0, t3) } }),
                        row("provision", 1, { predecessorId: "nx-plan-1", enteredAt: at(1, t3), endedAt: at(1, t3), outcome: supplied.outcome,
                            outputPreview: JSON.stringify(supplied.output),
                            supplied: { from: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-provision-1" }, by: { kind: "user", name: "Affan Dar" },
                                note: supplied.note, at: at(1, t3) } }),
                        ended ? row("configure", 1, { predecessorId: "nx-provision-1", enteredAt: at(2, t3), endedAt: at(8, t3), outcome: "configured" })
                            : row("configure", 1, { predecessorId: "nx-provision-1", enteredAt: at(2, t3), endedAt: null, state: "running", outcome: null }),
                        ...(ended ? [row("done", 1, { predecessorId: "nx-configure-1", enteredAt: at(9, t3), endedAt: at(9, t3), outcome: "succeeded" })] : []),
                    ],
                    inbox: [], outbox: [] } };
        },
    };
    const events = {
        [W2]: () => [
            { sessionId: W2, seq: 1, eventType: "workflow.started", createdAt: at(0, t2), data: { runId: `run-${W2}`, mode: "live", revision: 3,
                definitionHash: `h-${W2}`, irSha256: "ir", name: "provision-cluster", version: "1.2.0", initial: "validate", states: STATES } },
            { sessionId: W2, seq: 2, eventType: "workflow.failed", createdAt: at(307, t2), data: { runId: `run-${W2}`, stateId: "provision", outcome: null,
                error: { code: "timed_out", message: "provision timed out after 300 s." } } },
        ],
        [W3]: () => {
            const data = (stateId, extra = {}) => ({ runId: `run-${W3}`, nodeExecutionId: `nx-${stateId}-1`, stateId, scopeId: "root", ordinal: 1, type: "script", ...extra });
            const reused = (stateId, seq) => ({ sessionId: W3, seq, eventType: "workflow.state_reused", createdAt: at(0, t3), data: data(stateId, {
                outcome: "ok", resultKind: "business", reusedFrom: { workflowId: W2, runId: `run-${W2}`, executionId: `nx-${stateId}-1` } }) });
            return [
                // An active #3 has run for 2 h 03 min (the longest elapsed time a phone's chip shows).
                { sessionId: W3, seq: 1, eventType: "workflow.started", createdAt: at(rerunActive ? -activeForSeconds : 0, t3), data: { runId: `run-${W3}`, mode: "live", revision: 3,
                    definitionHash: `h-${W3}`, irSha256: "ir", name: "provision-cluster", version: "1.2.0", initial: "validate", states: STATES } },
                reused("validate", 2), reused("plan", 3),
                { sessionId: W3, seq: 4, eventType: "workflow.state_supplied", createdAt: at(1, t3), data: data("provision", { outcome: state.supplied.outcome,
                    resultKind: "business", by: { kind: "user", provider: "dev", subject: "affan", displayName: "Affan Dar" }, note: state.supplied.note,
                    suppliedAt: at(1, t3) }) },
                { sessionId: W3, seq: 5, eventType: "workflow.state_started", createdAt: at(2, t3), data: data("configure", { step: 4, kvRevision: 1 }) },
                ...(rerunActive ? [] : [
                    { sessionId: W3, seq: 6, eventType: "workflow.state_completed", createdAt: at(8, t3), data: data("configure", { step: 4, outcome: "configured",
                        resultKind: "business", durationMs: 6000 }) },
                    { sessionId: W3, seq: 7, eventType: "workflow.completed", createdAt: at(9, t3), data: { runId: `run-${W3}`, name: "provision-cluster",
                        stateId: "done", outcome: "succeeded" } },
                ]),
            ];
        },
    };
    await page.routeWebSocket("**/api/v1/ws", () => {});
    await page.route("**/api/v1/**", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const pathname = url.pathname;
        const answer = (result) => route.fulfill({ json: { ok: true, result } });
        const refuse = (status, code, message, details) => route.fulfill({ status, json: { ok: false, error: { code, message, ...(details ? { details } : {}) } } });
        const sessions = [SESSION, ...state.rows];
        // A server that takes re-runs says so in its bootstrap (M1): without it the client sends no rerunFrom or rerunPlan.
        if (pathname === "/api/v1/bootstrap") return route.fulfill({ json: { ok: true, workflows: { schema: 1, enabled: true, rerun: true } } });
        if (pathname.endsWith("/models")) return answer([{ providerId: "test", modelName: "test-model", qualifiedName: "test:test-model" }]);
        if (pathname.endsWith("/providers")) return answer({ providers: [{ name: "test", typeId: "test", class: "shared", hasCredential: true, usableByMe: true }] });
        if (pathname.endsWith("/providers/status")) return answer({ providers: [] });
        if (pathname.endsWith("/defaults")) return answer({});
        if (pathname.endsWith("/management/sessions")) return answer({ sessions, hasMore: false, nextCursor: null });
        if (pathname.endsWith("/sessions") && req.method() === "GET") return answer({ sessions, hasMore: false });
        const view = () => ({ ...state.definition, current: state.definition.revisions.find((entry) => entry.revision === state.definition.currentRevision) });
        if (pathname.endsWith(`/sessions/${AGENT_ID}/workflow-definitions`) && req.method() === "GET") {
            // Review header-two-rows F2: a test can make the definitions' refresh fail (`definitionsFail`), so the cached list stays.
            state.definitionReads = (state.definitionReads ?? 0) + 1;
            if (state.definitionsFail) return refuse(502, "UPSTREAM_UNAVAILABLE", "The definitions could not be read.");
            return answer([view()]);
        }
        if (pathname.endsWith(`/sessions/${AGENT_ID}/workflow-definition`) && req.method() === "GET") {
            const number = JSON.parse(url.searchParams.get("revision") ?? "null");
            const summary = state.definition.revisions.find((entry) => entry.revision === number);
            if (!summary) return refuse(404, "REVISION_NOT_FOUND", `provision-cluster has no revision ${number}.`);
            return answer({ ...view(), revision: { ...summary, yaml: `apiVersion: pilotswarm.dev/v1\nkind: Workflow\nmetadata: { name: provision-cluster }\n# ${number}\n`,
                diagnostics: [] }, graph: { ...graph, revision: number }, personCommands: true, viewer: { allowed: true, reason: null } });
        }
        if (pathname.endsWith(`/sessions/${AGENT_ID}/workflow-definitions/start`) && req.method() === "POST") {
            const body = req.postDataJSON();
            state.starts.push(body);
            if (state.holdStart) await state.holdStart;
            if (state.receipts.has(body.operationId)) return answer({ ...state.receipts.get(body.operationId), replayed: true });
            const rerunFrom = body.rerunFrom ?? {};
            if (!decision && rerunFrom.mode === "supply" && !String(rerunFrom.result?.output?.resourceId ?? "").startsWith("/subscriptions/")) {
                return refuse(422, "RERUN_SUPPLIED_RESULT_INVALID", "The supplied output does not match provision's outputSchema.",
                    { problems: [{ path: "/output/resourceId", message: "must match pattern \"^/subscriptions/\"" }] });
            }
            start({ outcome: rerunFrom.result?.outcome, output: rerunFrom.result?.output, note: rerunFrom.note });
            const receipt = { operation: "start", definitionId: "def-pc", name: "provision-cluster", revision: body.revision ?? 3, workflowId: W3,
                runId: `run-${W3}`, replayed: false };
            state.receipts.set(body.operationId, receipt);
            return answer(receipt);
        }
        // Review header-two-rows F2: a Workflow deleted from its row (the server drops its session and its list entry).
        if (req.method() === "DELETE" && state.rows.some((item) => pathname.endsWith(`/sessions/${item.sessionId}`))) {
            const id = pathname.split("/").pop();
            state.rows = state.rows.filter((item) => item.sessionId !== id);
            if (!state.definitionsFail) state.definition.workflows = state.definition.workflows.filter((item) => item.workflowSessionId !== id);
            return answer({});
        }
        if (pathname.includes(`/sessions/${AGENT_ID}/events`)) return answer([]);
        if (pathname.endsWith(`/sessions/${AGENT_ID}`)) return answer({ ...SESSION, events: [], messages: [] });
        for (const item of state.rows) {
            if (pathname.endsWith(`/sessions/${item.sessionId}/workflow`) && req.method() === "GET") {
                // A test's older pages (`state.olderPage`) and read model changes (`state.shape`).
                const cursor = url.searchParams.get("cursor");
                if (cursor !== null && state.olderPage) return state.olderPage(item.sessionId, JSON.parse(cursor), answer);
                const rerunPlan = url.searchParams.get("rerunPlan");
                if (rerunPlan !== null) {
                    const query = JSON.parse(rerunPlan);
                    state.plans.push({ url: req.url(), query });
                    const fault = state.planFault?.(query) ?? null;
                    if (fault?.wait) await fault.wait;
                    if (fault?.fail) return refuse(502, "UPSTREAM_UNAVAILABLE", PLAN_FAILED);
                    return answer({ ...models[item.sessionId](), rerunPlan: planFor(query, decision) });
                }
                return answer(state.shape ? state.shape(item.sessionId, models[item.sessionId]()) : models[item.sessionId]());
            }
            if (pathname.includes(`/sessions/${item.sessionId}/events`)) return answer(events[item.sessionId]?.() ?? []);
            if (pathname.endsWith(`/sessions/${item.sessionId}`)) return answer({ ...item, events: [], messages: [] });
        }
        return route.fallback();
    });
    return state;
}

const workflowTab = (page) => page.locator(".ps-wf-tab").filter({ visible: true }).first();
const graphOf = (main) => main.getByRole("group", { name: "Workflow graph" });
const sheetOf = (page) => page.getByRole("dialog", { name: /^Re-run provision-cluster/ });
const panelTab = (main, name) => main.getByRole("tablist", { name: "Workflow panel" }).getByRole("tab", { name, exact: true });

/** Page errors and console errors, both kept from the start (the spec's last word: there are none). */
function watchErrors(page) {
    const errors = [];
    page.on("pageerror", collectPageErrors(errors));
    page.on("console", collectConsoleErrors(errors));
    return errors;
}

/** The session's Workflow tab, its Workflows view, and Workflow #`number` open. */
async function openWorkflow(page, number) {
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    const shown = page.locator(".ps-wf-tab").filter({ visible: true }).first();
    await shown.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
    const main = workflowTab(page);
    await expect(main).toHaveAttribute("data-session-definitions", "true");
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
    await main.getByRole("table", { name: "Workflows of provision-cluster" }).getByRole("button", { name: `Open provision-cluster #${number}`, exact: true }).click();
    await expect(main.locator(`.ps-wf-body[data-session-id="${{ 1: W1, 2: W2, 3: W3 }[number]}"]`)).toBeVisible();
    await expect(graphOf(main)).toHaveAttribute("data-renderer", "flow");
    return main;
}

/**
 * A step's Node panel. Owner 2026-11-30T04:30Z: a click or tap only selects the step; the panel opens from its Node tab (on
 * a phone, from Panes, whose sheet then shows Node).
 */
async function inspect(main, id, phone) {
    const card = graphOf(main).getByRole("button", { name: `Inspect ${id}`, exact: true });
    await card.click();
    await expect(card).toHaveAttribute("aria-pressed", "true");
    const node = main.getByRole("tablist", { name: "Workflow panel" }).getByRole("tab", { name: "Node", exact: true });
    if (phone) {
        const sheet = main.locator(".ps-wf-panel:is(.is-sheet, .is-panes)");
        if (!(await sheet.isVisible())) await main.getByRole("button", { name: /^Panes — / }).click();
        await expect(sheet).toBeVisible();
        if ((await node.getAttribute("aria-selected")) !== "true") await node.click();
    } else if ((await node.getAttribute("aria-selected")) !== "true") await node.click();
    const panel = main.locator(".ps-wf-node").filter({ visible: true });
    await expect(panel.locator(".ps-wf-node-head strong")).toHaveText(id);
    return panel;
}

/** Every control of the open sheet a finger uses, and every field one types in: { what, width, height, fontSize }. */
const sheetTargets = (sheet) => sheet.evaluate((dialog) => {
    const out = [];
    for (const element of dialog.querySelectorAll("button, select, input[type=text], textarea, .ps-wf-choice, summary")) {
        const box = element.getBoundingClientRect();
        if (!box.width || !box.height || getComputedStyle(element).visibility === "hidden") continue;
        out.push({ what: `${element.tagName.toLowerCase()}.${element.className || ""}[${(element.textContent || element.getAttribute("aria-label") || "").trim().slice(0, 30)}]`,
            tag: element.tagName.toLowerCase(), width: box.width, height: box.height, fontSize: parseFloat(getComputedStyle(element).fontSize) });
    }
    return out;
});

/** The contrast of each element's text on what is painted under it (alpha and color-mix resolved by the browser), for `selectors`. */
const contrasts = (page, selectors) => page.evaluate((list) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const rgba = (css) => {
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = "rgba(0,0,0,0)"; ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        return [r, g, b, a / 255];
    };
    const over = (fg, bg) => {
        const a = fg[3] + bg[3] * (1 - fg[3]);
        return a ? [...[0, 1, 2].map((i) => (fg[i] * fg[3] + bg[i] * bg[3] * (1 - fg[3])) / a), a] : [0, 0, 0, 0];
    };
    const ground = (element) => {
        const layers = [];
        for (let node = element; node; node = node.parentElement) layers.push(rgba(getComputedStyle(node).backgroundColor));
        return layers.reduceRight((under, layer) => over(layer, under), [255, 255, 255, 1]);
    };
    const luminance = (color) => color.slice(0, 3).map((c) => c / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const out = [];
    for (const selector of list) {
        for (const element of document.querySelectorAll(selector)) {
            const box = element.getBoundingClientRect();
            if (!box.width || !box.height) continue;
            const bg = ground(element);
            const fg = over(rgba(getComputedStyle(element).color), bg);
            const [l1, l2] = [luminance(fg), luminance(bg)];
            out.push({ selector, text: element.textContent.trim().slice(0, 40), ratio: Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100 });
        }
    }
    return out;
}, selectors);

test("entry points (desktop): the failure banner, the Node panel and the timeline in history open the sheet; the source revision is chosen and a newer one that fits is read again", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    const main = await openWorkflow(page, 2);

    // The failure banner: the server picks the visit (an empty plan query).
    const banner = main.locator('[data-action="rerun-from-failure"]');
    await expect(banner).toBeEnabled();
    await expect(banner).toHaveText("Re-run from here…");
    await expect(banner).toHaveAttribute("title", /reusing the steps before this one/);
    await banner.click();
    const sheet = sheetOf(page);
    await expect(sheet).toHaveAccessibleName("Re-run provision-cluster #2 from here");
    await expect(sheet).not.toHaveClass(/is-sheet/);
    expect(state.plans[0].query).toEqual({});
    await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText("provision · visit 1");
    await expect(sheet.locator(".ps-wf-dialog-sub")).toHaveText("Starts #3. #2 stays as it is.");
    // OQ1: the scripts keep the tools the session gave #2.
    await expect(sheet.locator('[data-field="rerun-grant"]')).toHaveText(/^Scripts use the tools this session gave #2 on \d{4}-\d{2}-\d{2}\.$/);
    // Decision 8: the source revision is chosen; the newest one fits and is offered unchosen.
    const revisions = sheet.locator('[data-field="rerun-revision"]');
    await expect(revisions.getByRole("radio", { name: /^3\s+the one #2 ran$/ })).toBeChecked();
    const newer = revisions.getByRole("radio", { name: /^4\s+newest · Revision 4 also fits$/ });
    await expect(newer).not.toBeChecked();
    await expect(newer).toBeEnabled();
    await expect(sheet.getByRole("radio", { name: "Run this step again", exact: true })).toBeChecked();
    await expect(sheet.locator('[data-field="rerun-effect"]')).toHaveText("Runs provision · visit 1 again.");
    await expect(sheet.locator('[data-field="rerun-reused"] > summary')).toHaveText("Reused: 2 steps");
    await expect(sheet.locator('[data-field="rerun-warnings"]')).toHaveCount(0);
    await shot(page, "rerun-sheet-banner-1280");
    // Choosing revision 4 reads the plan for it; its warning shows. Back to 3, the warning goes.
    await newer.check();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1", mode: "run_again", revision: 4 });
    await expect(sheet.locator('[data-field="rerun-warnings"]')).toHaveText(REV4_WARNING);
    await expect(newer).toBeChecked();
    await revisions.getByRole("radio", { name: /^3\s/ }).check();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1", mode: "run_again", revision: 3 });
    await expect(sheet.locator('[data-field="rerun-warnings"]')).toHaveCount(0);
    await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(sheet).toHaveCount(0);

    // Owner 2026-11-30T04:30Z: the Node panel has no Re-run from here…; the header's Step re-run re-runs the step selected.
    const panel = await inspect(main, "plan", false);
    await expect(panel.locator('[data-action="rerun-from-node"]')).toHaveCount(0);
    const stepRerun = main.locator('.ps-wf-bar.is-run [data-action="rerun-step"]');
    await expect(stepRerun).not.toHaveAttribute("aria-disabled", "true");
    await expect(stepRerun).toHaveAttribute("data-execution", "nx-plan-1");
    await expect(stepRerun).toHaveAccessibleDescription("Re-run from plan (visit 1)…");
    await stepRerun.click();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-plan-1" });
    await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText("plan · visit 1");
    await expect(sheet.getByRole("radio", { name: "Keep this step's result and go on", exact: true })).toBeChecked();
    await expect(sheet.getByRole("radio", { name: "Supply this step's result and go on", exact: true })).toHaveCount(0);
    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sheet).toHaveCount(0);

    // The timeline: no Re-run button, in Live or in history; Step re-run re-runs the visit the timeline shows.
    const timeline = main.getByRole("group", { name: "Timeline" });
    await expect(timeline.locator('[data-action="rerun-from-timeline"]')).toHaveCount(0);
    const back = timeline.locator('[data-action="replay-back"]');
    const latest = timeline.locator('[data-action="replay-live"]');
    // Owner 2026-11-29: the timeline is one row in Live and in history, so it keeps one height and Step back stays under the
    // pointer. Owner 2026-11-30T04:30Z: its icons never move (Full forward is off in Live, never gone).
    const middle = box => box.y + box.height / 2;
    const backLive = await back.boundingBox();
    const barLive = await timeline.boundingBox();
    const latestLive = await latest.boundingBox();
    expect(Math.abs(middle(latestLive) - middle(backLive))).toBeLessThanOrEqual(1);
    await expect(latest).toHaveAttribute("aria-disabled", "true");
    await back.click();
    await expect(timeline).toHaveAttribute("data-mode", "history");
    await expect(timeline.locator('[data-action="rerun-from-timeline"]')).toHaveCount(0);
    await expect(latest).not.toHaveAttribute("aria-disabled", "true");
    const backHistory = await back.boundingBox();
    expect(Math.abs(backHistory.x - backLive.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(backHistory.y - backLive.y)).toBeLessThanOrEqual(1);
    expect(Math.abs((await latest.boundingBox()).x - latestLive.x)).toBeLessThanOrEqual(1);
    expect(Math.abs((await timeline.boundingBox()).height - barLive.height)).toBeLessThanOrEqual(1);
    await expect(graphOf(main).locator(".ps-wf-graph-status")).toHaveText(/^Replay · /);
    await stepRerun.click();
    const asked = state.plans.at(-1).query;
    expect(Object.keys(VISITS)).toContain(asked.executionId);
    await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText(`${VISITS[asked.executionId]} · visit 1`);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    expect(state.starts).toEqual([]);
    expect(errors).toEqual([]);
});

test("entry points (phone): the failure banner and the Node panel open a bottom sheet; the timeline offers none", async ({ page }) => {
    await page.setViewportSize(PHONE);
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    const main = await openWorkflow(page, 2);
    const banner = main.locator('[data-action="rerun-from-failure"]');
    await expect(banner).toBeVisible();
    expect((await banner.boundingBox()).height).toBeGreaterThanOrEqual(44 - 0.01);
    await banner.click();
    const sheet = sheetOf(page);
    await expect(sheet).toHaveClass(/is-sheet/);
    await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText("provision · visit 1");
    // A bottom sheet: the window's whole width, down to its bottom edge.
    const box = await sheet.boundingBox();
    expect(Math.abs(box.x)).toBeLessThan(1);
    expect(Math.abs(box.width - PHONE.width)).toBeLessThan(1);
    expect(Math.abs(box.y + box.height - PHONE.height)).toBeLessThan(1);
    await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(sheet).toHaveCount(0);

    const panel = await inspect(main, "provision", true);
    await expect(panel.locator('[data-action="rerun-from-node"]')).toHaveCount(0);
    await main.getByRole("button", { name: /^Close (panes|the panel)$/ }).click();
    const stepRerun = main.locator('.ps-wf-bar.is-run [data-action="rerun-step"]');
    expect(Math.min(...Object.values(await stepRerun.boundingBox()).slice(2))).toBeGreaterThanOrEqual(44 - 0.01);
    await stepRerun.click();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1" });
    await expect(sheet).toHaveClass(/is-sheet/);
    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    const timeline = main.getByRole("group", { name: "Timeline" });
    await timeline.locator('[data-action="replay-back"]').click();
    await expect(timeline).toHaveAttribute("data-mode", "history");
    await expect(main.locator('[data-action="rerun-from-timeline"]')).toHaveCount(0);
    expect(errors).toEqual([]);
});

// Review header-two-rows R3-3: the person's selection wins over the replay. The replay shows plan; the person selects
// validate: Step re-run re-runs validate, and says so. The timeline never selects a node: moving it keeps validate selected,
// and Full forward (Latest) keeps it too. With no node selected (a fresh page), Step re-run re-runs the visit the replay shows.
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "R3-3" (from packages/app/web, after build).
for (const [name, size, touch] of [["1440", { width: 1440, height: 900 }, false], ["390", PHONE, true]]) {
    test(`R3-3 (${name}): Step re-run uses the node the person selected over the visit a replay shows`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        const errors = watchErrors(page);
        const state = await routeRerun(page);
        const main = await openWorkflow(page, 2);
        const timeline = main.getByRole("group", { name: "Timeline" });
        const status = graphOf(main).locator(".ps-wf-graph-status");
        const stepRerun = main.locator('.ps-wf-bar.is-run [data-action="rerun-step"]');
        // No node selected: the replay's visit (plan).
        await timeline.locator('[data-action="replay-back"]').click();
        await expect(status).toHaveText(/^Replay · \d{2}:\d{2}:\d{2} · plan visit 1/);
        await expect(stepRerun).toHaveAttribute("data-execution", "nx-plan-1");
        await expect(stepRerun).toHaveAccessibleDescription("Re-run from plan (visit 1)…");
        // The person selects validate while the replay still shows plan: validate wins.
        const validate = graphOf(main).getByRole("button", { name: "Inspect validate", exact: true });
        await validate.click();
        await expect(validate).toHaveAttribute("aria-pressed", "true");
        await expect(status).toHaveText(/^Replay · \d{2}:\d{2}:\d{2} · plan visit 1/);
        await expect(stepRerun).toHaveAttribute("data-execution", "nx-validate-1");
        await expect(stepRerun).toHaveAccessibleDescription("Re-run from validate (visit 1)…");
        // The timeline moves; the selection stays (it never writes the selection).
        await timeline.locator('[data-action="replay-back"]').click();
        await expect(status).toHaveText(/^Replay · \d{2}:\d{2}:\d{2} · validate visit 1/);
        await timeline.locator('[data-action="replay-on"]').click();
        await expect(status).toHaveText(/plan visit 1/);
        await expect(validate).toHaveAttribute("aria-pressed", "true");
        await expect(stepRerun).toHaveAttribute("data-execution", "nx-validate-1");
        await stepRerun.click();
        await expect.poll(() => state.plans.at(-1)?.query?.executionId).toBe("nx-validate-1");
        const sheet = sheetOf(page);
        await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText("validate · visit 1");
        await page.keyboard.press("Escape");
        await expect(sheet).toHaveCount(0);
        // Back at the end (Latest): validate is still the one selected.
        await timeline.locator('[data-action="replay-live"]').click();
        await expect(timeline).toHaveAttribute("data-mode", "live");
        await expect(validate).toHaveAttribute("aria-pressed", "true");
        await expect(stepRerun).toHaveAttribute("data-execution", "nx-validate-1");
        expect(state.starts).toEqual([]);
        expect(errors).toEqual([]);
        await context.close();
    });
}

/**
 * Review header-two-rows R4-1: #2's run has older visits without end (each older page one validate visit, a second earlier,
 * with an older cursor), and its pages can be held: `older.hold(n)` holds the n-th older read until `older.release()`.
 * `older.reads` counts the older reads by Workflow.
 */
function olderPagesOf(state) {
    const older = { reads: { [W1]: 0, [W2]: 0, [W3]: 0 }, total: 0, holdAt: null, held: null,
        hold(n) { this.holdAt = n; }, release() { const go = this.held; this.held = null; go?.(); } };
    state.shape = (id, model) => {
        if (id !== W2) return model;
        const first = model.run.nodeExecutions[0];
        return { ...model, run: { ...model.run, pages: { executions: { order: "newest_first", limit: 3, openComplete: true,
            nextCursor: { runId: model.run.runId, section: "executions", before: first.nodeExecutionId } } } } };
    };
    state.olderPage = async (id, cursor, answer) => {
        older.reads[id] += 1;
        older.total += 1;
        if (older.holdAt === older.total) await new Promise((resolve) => { older.held = resolve; });
        const n = older.total;
        const at = new Date(Date.parse("2026-01-01T00:00:00.000Z") - n * 1_000).toISOString();
        return answer({ runId: cursor.runId, section: "executions", items: [{ nodeExecutionId: `nx-old-${n}`, stateId: "validate", ordinal: 1, state: "completed",
            outcome: "ok", resultKind: "business", winner: "controller", attempts: 0, kvRevision: 1, enteredAt: at, endedAt: at }],
            nextCursor: { runId: cursor.runId, section: "executions", before: `nx-old-${n}` } });
    };
    return older;
}

// Review header-two-rows R4-1: a Full rewind belongs to the run shown. Switching to another Workflow, or leaving the view,
// while its page is held (or while it waits behind a Step back's read): the held page may still arrive, but no further
// page is asked for the old run.
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "R4-1" (from packages/app/web, after build).
for (const leave of ["switching to Workflow #1", "leaving for the Workflows list"]) {
    test(`R4-1: ${leave} during a Full rewind asks for no further page of the old run`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const errors = watchErrors(page);
        const state = await routeRerun(page);
        const older = olderPagesOf(state);
        older.hold(1);
        const main = await openWorkflow(page, 2);
        const timeline = main.getByRole("group", { name: "Timeline" });
        await timeline.getByRole("button", { name: "Full rewind", exact: true }).click();
        await expect.poll(() => older.held !== null).toBe(true);
        if (leave.startsWith("switching")) {
            await main.getByRole("combobox", { name: "Workflow", exact: true }).selectOption(W1);
            await expect(main.locator(`.ps-wf-body[data-session-id="${W1}"]`)).toBeVisible();
        } else {
            await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
            await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
        }
        older.release();
        await page.waitForTimeout(1_500);
        expect(older.reads[W2], "only the page already asked for").toBe(1);
        expect(errors).toEqual([]);
    });
}

test("R4-1: leaving the view while a Full rewind waits behind a Step back's read asks for no further page of the old run", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    const older = olderPagesOf(state);
    older.hold(1);
    const main = await openWorkflow(page, 2);
    const timeline = main.getByRole("group", { name: "Timeline" });
    const back = timeline.getByRole("button", { name: "Step back", exact: true });
    // Latest, plan, validate (the oldest loaded), then a Step back reads the older page (held).
    for (let press = 0; press < 3; press += 1) await back.click();
    await expect.poll(() => older.held !== null).toBe(true);
    // Full rewind now waits for that read (the controller reads one page at a time).
    await timeline.getByRole("button", { name: "Full rewind", exact: true }).click();
    await page.waitForTimeout(400);
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
    await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
    older.release();
    await page.waitForTimeout(1_500);
    expect(older.reads[W2], "only the page already asked for").toBe(1);
    expect(errors).toEqual([]);
});

// Owner 2026-11-28: the mobile layout (920 px or less), not only a phone, re-runs from the header. Owner 2026-11-30T04:30Z:
// its Step re-run offers the visit the timeline shows.
test("entry points (mobile layout, 800 px): the timeline offers no Re-run from here…; the header's Step re-run offers the visit shown", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    const main = await openWorkflow(page, 2);
    const timeline = main.getByRole("group", { name: "Timeline" });
    await timeline.locator('[data-action="replay-back"]').click();
    await expect(timeline).toHaveAttribute("data-mode", "history");
    await expect(main.locator('[data-action="rerun-from-timeline"]')).toHaveCount(0);
    const item = main.getByRole("button", { name: "Step re-run", exact: true });
    await expect(item).toHaveAttribute("data-execution", "nx-plan-1");
    await expect(item).not.toHaveAttribute("aria-disabled", "true");
    await expect(item).toHaveAccessibleDescription("Re-run from plan (visit 1)…");
    await item.click();
    await expect.poll(() => state.plans.at(-1)?.query).toEqual({ executionId: "nx-plan-1" });
    expect(errors).toEqual([]);
});

// Owner 2026-11-30T04:30Z: Step re-run (left of Full re-run, at the row's end) is off until a step is selected, and says so; then
// it opens the plan for that step's visit; the keyboard reaches it in order; Full re-run (Run again…) still opens Start.
test("Step re-run: off without a step, then the selected step's plan; Full re-run is Run again…, at the row's end", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    const main = await openWorkflow(page, 2);
    const bar = main.locator(".ps-wf-bar.is-run");
    const step = bar.getByRole("button", { name: "Step re-run", exact: true });
    const full = bar.getByRole("button", { name: "Run again…", exact: true });
    const sheet = sheetOf(page);
    // The two icons are the row's last, Step re-run first.
    const [stepBox, fullBox] = [await step.boundingBox(), await full.boundingBox()];
    expect(stepBox.x + stepBox.width).toBeLessThanOrEqual(fullBox.x + 0.5);
    expect(await bar.evaluate((row) => [...row.querySelectorAll("button")].filter((b) => b.getClientRects().length).at(-1)?.getAttribute("aria-label")))
        .toBe("Run again…");
    await expect(full).toHaveAttribute("data-tone", "success");
    await expect(bar.locator('[data-action="run-again-menu"], [role="menu"]')).toHaveCount(0);
    await full.click();
    const start = page.getByRole("dialog", { name: "Run provision-cluster again", exact: true });
    await expect(start).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(start).toBeHidden();
    await expect(step).toHaveAttribute("aria-disabled", "true");
    await expect(step).toHaveAccessibleDescription("Select a step in the graph to re-run from it");
    await step.dispatchEvent("click");
    expect(state.plans).toEqual([]);
    // Selecting the step does not open the panel; Step re-run then names it and opens its plan (keyboard too).
    await graphOf(main).getByRole("button", { name: "Inspect provision", exact: true }).click();
    await expect(main.locator(".ps-wf-node")).toHaveCount(0);
    await expect(step).toHaveAccessibleDescription("Re-run from provision (visit 1)…");
    await step.focus();
    await step.press("Enter");
    await expect.poll(() => state.plans.at(-1)?.query).toEqual({ executionId: "nx-provision-1" });
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    expect(errors).toEqual([]);
});

test("on a phone, Step re-run opens the timeline visit shown in the re-run sheet", async ({ page }) => {
    await page.setViewportSize(PHONE);
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    const main = await openWorkflow(page, 2);
    const timeline = main.getByRole("group", { name: "Timeline" });
    await timeline.locator('[data-action="replay-back"]').click();
    await expect(timeline).toHaveAttribute("data-mode", "history");
    const step = main.getByRole("button", { name: "Step re-run", exact: true });
    const box = await step.boundingBox();
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44 - 0.01);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    await expect(step).toHaveAttribute("data-execution", "nx-plan-1");
    await step.click();
    await expect.poll(() => state.plans.at(-1)?.query).toEqual({ executionId: "nx-plan-1" });
    await expect(sheetOf(page)).toHaveClass(/is-sheet/);
    expect(errors).toEqual([]);
});

for (const [label, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    const phone = viewport === PHONE;
    test(`supply end to end (${label}): the supplied result's checks, Start's 422, operation ids (N5), no output in a plan read (M6), and #3 as reused and supplied`, async ({ page }) => {
        await page.setViewportSize(viewport);
        const errors = watchErrors(page);
        const state = await routeRerun(page);
        const main = await openWorkflow(page, 2);
        await main.locator('[data-action="rerun-from-failure"]').click();
        const sheet = sheetOf(page);
        await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText("provision · visit 1");

        // Supply this step's result: the plan is read again in supply, and the editor shows the step's outcomes.
        await sheet.getByRole("radio", { name: "Supply this step's result and go on", exact: true }).check();
        await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1", mode: "supply", revision: 3 });
        const supply = sheet.locator('[data-field="rerun-supply"]');
        await expect(supply).toBeVisible();
        const start = sheet.locator('[data-action="rerun-start"]');
        await expect(start).toHaveText("Start #3");
        await expect(start).toBeDisabled();
        await expect(start).toHaveAttribute("title", "Choose an outcome.");
        const outcome = supply.locator('[data-field="rerun-outcome"]');
        await expect(outcome.locator("option")).toHaveText(["Choose an outcome…", "provisioned → configure · visit 1", "failed → no route"]);
        await outcome.selectOption("provisioned");
        await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1", mode: "supply", revision: 3, outcome: "provisioned" });
        await expect(sheet.locator('[data-field="rerun-effect"]')).toHaveText("provision · visit 1 does not run; supplied as 'provisioned'. Runs configure next.");

        // The schema's fields (both required), then the same value as JSON and back.
        const field = (name) => supply.locator(`[data-output-field="${name}"]`);
        await expect(supply.locator('[data-action="rerun-output-fields"]')).toHaveAttribute("aria-pressed", "true");
        await expect(supply.getByText("resourceId *", { exact: true })).toBeVisible();
        await field("resourceId").fill(BAD_ID);
        await expect(start).toHaveAttribute("title", "objectId is required.");
        await field("objectId").fill(OBJECT_ID);
        await supply.locator('[data-action="rerun-output-json"]').click();
        await expect(supply.locator('[data-action="rerun-output-json"]')).toHaveAttribute("aria-pressed", "true");
        const json = supply.locator('textarea[data-field="rerun-output-json"]');
        expect(JSON.parse(await json.inputValue())).toEqual({ resourceId: BAD_ID, objectId: OBJECT_ID });
        await expect(supply.locator('[data-field="rerun-schema"] > summary')).toHaveText("Schema hint");
        // Review D10: opened, the hint is part of the dialog's one scrolling body, not a scroll region of its own.
        await supply.locator('[data-field="rerun-schema"] > summary').click();
        const hint = await supply.locator('[data-field="rerun-schema"] > pre').evaluate((element) => {
            const style = getComputedStyle(element);
            return { overflowY: style.overflowY, maxHeight: style.maxHeight, inBody: Boolean(element.closest(".ps-wf-dialog-body")),
                px: parseFloat(style.fontSize), base: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ps-font-size-base")) };
        });
        expect({ ...hint, px: undefined, base: undefined }).toEqual({ overflowY: "visible", maxHeight: "none", inBody: true, px: undefined, base: undefined });
        // Review D12: 0.9em of the dialog text, and on a phone exactly 1 px under that.
        expect(hint.px).toBeCloseTo(0.9 * hint.base - (phone ? 1 : 0), 2);
        await supply.locator('[data-field="rerun-schema"] > summary').click();
        await supply.locator('[data-action="rerun-output-fields"]').click();
        await expect(field("resourceId")).toHaveValue(BAD_ID);
        await expect(field("objectId")).toHaveValue(OBJECT_ID);

        // Start stays off while Why is blank (spaces too).
        await expect(start).toBeDisabled();
        await expect(start).toHaveAttribute("title", "Say why this result is supplied.");
        const why = supply.locator('[data-field="rerun-note"]');
        await why.fill("   ");
        await expect(start).toBeDisabled();
        await why.fill(WHY);
        await expect(start).toBeEnabled();
        await shot(page, `rerun-supply-filled-${viewport.width}`);

        // Start's 422: its problems under the output, and the sheet stays open.
        await start.click();
        const problems = supply.locator('[data-field="rerun-output-problems"]');
        await expect(problems).toHaveText('/output/resourceId: must match pattern "^/subscriptions/"');
        await expect(sheet.locator('[data-field="rerun-start-error"]')).toContainText("The supplied output does not match provision's outputSchema.");
        expect(state.starts).toHaveLength(1);
        await shot(page, `rerun-supply-422-${viewport.width}`);
        // The same request again keeps its operation id (N5): the server answers a repeat with the first answer.
        await start.click();
        await expect.poll(() => state.starts.length).toBe(2);
        await expect(problems).toBeVisible();
        expect(state.starts[1].operationId).toBe(state.starts[0].operationId);

        // An edited output is a new request: a new operation id; a double-click of it is one request id.
        await field("resourceId").fill(GOOD_ID);
        await expect(problems).toHaveCount(0);
        let release;
        state.holdStart = new Promise((resolve) => { release = resolve; });
        await start.dblclick();
        await expect.poll(() => state.starts.length).toBeGreaterThanOrEqual(3);
        await expect(start).toHaveText("Starting…");
        release();
        await expect(sheet).toHaveCount(0);
        const sent = state.starts.slice(2);
        expect(new Set(sent.map((body) => body.operationId)).size).toBe(1);
        expect(sent[0].operationId).not.toBe(state.starts[0].operationId);
        expect(sent[0]).toEqual({ definitionId: "def-pc", revision: 3, operationId: sent[0].operationId, rerunFrom: { workflowId: W2,
            executionId: "nx-provision-1", mode: "supply", result: { outcome: "provisioned", output: { resourceId: GOOD_ID, objectId: OBJECT_ID } }, note: WHY } });
        // M6: a plan read names a visit, a mode, a revision and an outcome; never an output or a note.
        expect(state.plans.length).toBeGreaterThanOrEqual(3);
        for (const plan of state.plans) {
            expect(Object.keys(plan.query).every((key) => ["executionId", "mode", "revision", "outcome"].includes(key)), plan.url).toBe(true);
            const raw = decodeURIComponent(plan.url);
            for (const secret of [BAD_ID, GOOD_ID, OBJECT_ID, WHY, "output", "note"]) expect(raw, plan.url).not.toContain(secret);
        }

        // #3 opens: what it re-ran, its reused steps (✓ Reused from #2, muted), its supplied step (✎, a dashed edge).
        await expect(main.locator(`.ps-wf-body[data-session-id="${W3}"]`)).toBeVisible();
        // A phone's compact header keeps it in the state's details, in the same words.
        await expect(main.locator('[data-field="rerun-of"]')).toHaveText("Re-run of #2 · supplied provision · visit 1");
        const graph = graphOf(main);
        for (const id of ["validate", "plan"]) {
            const card = graph.locator(`.ps-workflow-node[data-node-id="${id}"]`);
            await expect(card).toHaveAttribute("data-reused", "true");
            await expect(card).not.toHaveAttribute("data-supplied", /.*/);
            await expect(card.locator(".ps-workflow-node-meta.is-state")).toHaveText("✓Reused from #2");
        }
        const supplied = graph.locator('.ps-workflow-node[data-node-id="provision"]');
        await expect(supplied).toHaveAttribute("data-supplied", "true");
        await expect(supplied).not.toHaveAttribute("data-reused", /.*/);
        await expect(supplied.locator('.ps-workflow-node-meta.is-state[data-state-mark="supplied"]')).toHaveText("✎Supplied (provisioned)");
        expect(await supplied.evaluate((element) => getComputedStyle(element).borderTopStyle)).toBe("dashed");
        await expect(graph.locator('.ps-workflow-node[data-node-id="configure"]')).not.toHaveAttribute("data-reused", /.*/);
        // The timeline's hatched band runs to where the re-run starts, the supplied visit marked at its end.
        const timeline = main.getByRole("group", { name: "Timeline" });
        const band = timeline.locator('[data-field="rerun-band"]');
        await expect(band).toHaveAttribute("title", "2 reused + 1 supplied");
        expect(await band.evaluate((element) => getComputedStyle(element).backgroundImage)).toContain("repeating-linear-gradient");
        const bandBox = await band.boundingBox();
        const marker = await timeline.locator('[data-field="rerun-supplied-marker"]').boundingBox();
        const track = await timeline.locator(".ps-wf-replay-track").boundingBox();
        expect(bandBox.width).toBeGreaterThan(4);
        expect(bandBox.x + bandBox.width).toBeLessThan(track.x + track.width);
        expect(Math.abs(marker.x + marker.width / 2 - (bandBox.x + bandBox.width))).toBeLessThan(3);
        await shot(page, `rerun-three-${viewport.width}`);

        // The Node panel: the supplied visit did not run, who gave it, and why (the Reason callout); Open in #2.
        const panel = await inspect(main, "provision", phone);
        const origin = panel.locator('[data-field="visit-provenance"][data-provenance="supplied"]');
        await expect(origin.locator(".ps-wf-provenance-head")).toHaveText(/^✎ Supplied in #3 \(did not run\) · by Affan Dar · /);
        await expect(origin.locator('[data-field="supplied-reason"]')).toHaveText(`Reason ${WHY}`);
        await expect(origin.locator('[data-action="open-rerun-origin"]')).toHaveText("Open in #2");
        await shot(page, `rerun-three-node-${viewport.width}`);
        if (phone) await main.getByRole("button", { name: /^Close (panes|the panel)$/ }).click();

        // The Log: the reused lines folded into one, the supplied line its own and in view. A phone opens the sheet with Panes
        // (owner, 2026-11-29: no row of panel tabs under the graph).
        if (phone) await main.getByRole("button", { name: /^Panes — / }).click();
        await panelTab(main, "Log").click();
        const log = main.getByRole("list", { name: "Workflow log" }).filter({ visible: true });
        const fold = log.locator('li.ps-wf-log-fold[data-log="reused"]');
        await expect(fold).toHaveCount(1);
        await expect(fold.locator("details > summary")).toContainText("2 steps reused from #2");
        expect(await fold.locator("details").evaluate((element) => element.open)).toBe(false);
        const line = log.locator(":scope > li", { hasText: "supplied → provisioned" });
        await expect(line).toBeVisible();
        await expect(line).toContainText(`✎ provision · visit 1 supplied → provisioned by Affan Dar (“${WHY}”)`);
        await expect(line).toHaveAttribute("data-level", "warning");
        // The browser logs each refused Start's 422 response itself; nothing else.
        expect(errors).toEqual(Array(2).fill("console: Failed to load resource: the server responded with a status of 422 (Unprocessable Entity)"));
    });

    test(`${label}: decision supply uses the plan outcomes and Why, with no output field or payload`, async ({ page }) => {
        const errors = watchErrors(page);
        await page.setViewportSize(viewport);
        const state = await routeRerun(page, { decision: true });
        const main = await openWorkflow(page, 2);
        await main.locator('[data-action="rerun-from-failure"]').click();
        const sheet = sheetOf(page);
        await sheet.getByRole("radio", { name: "Supply this step's result and go on", exact: true }).check();
        const outcome = sheet.getByLabel("Outcome *");
        const start = sheet.locator('[data-action="rerun-start"]');
        await expect(outcome.locator("option")).toHaveText(["Choose an outcome…", "engineering → configure · visit 1", "uncertain → failed · visit 1"]);
        await expect(sheet.locator('[data-field="rerun-output"]')).toHaveCount(0);
        await expect(start).toBeDisabled();
        await outcome.selectOption("engineering");
        await expect.poll(() => state.plans.at(-1).query.outcome).toBe("engineering");
        await expect(start).toBeDisabled();
        await sheet.getByLabel("Why *").fill("Engineering confirmed ownership.");
        await start.click();
        await expect.poll(() => state.starts[0]?.rerunFrom).toEqual({ workflowId: W2, executionId: "nx-provision-1", mode: "supply",
            result: { outcome: "engineering" }, note: "Engineering confirmed ownership." });
        expect(errors).toEqual([]);
    });
}

/**
 * The sheet of #2's failure banner, open on Run this step again with its plan read: { state, sheet, start, failure (the
 * failed read's alert), failed (it with Try again), retry }.
 */
async function openFailureSheet(page) {
    const state = await routeRerun(page);
    const main = await openWorkflow(page, 2);
    await main.locator('[data-action="rerun-from-failure"]').click();
    const sheet = sheetOf(page);
    await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText("provision · visit 1");
    await expect(sheet.getByRole("radio", { name: "Run this step again", exact: true })).toBeChecked();
    const start = sheet.locator('[data-action="rerun-start"]');
    await expect(start).toBeEnabled();
    const failed = sheet.locator('[data-field="rerun-read-error"]');
    await expect(failed).toHaveCount(0);
    return { state, sheet, start, failure: sheet.getByRole("alert").filter({ hasText: PLAN_FAILED }), failed,
        retry: failed.locator('[data-action="rerun-retry"]') };
}

test("H1: a plan read that fails keeps Start off and sends nothing; Try again reads the plan of the choice shown, and Start sends that", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const errors = watchErrors(page);
    const { state, sheet, start, failure, failed, retry } = await openFailureSheet(page);

    // Keep this step's result: its plan read fails. Run this step again's plan does not let Start go, even pressed.
    state.planFault = () => ({ fail: true });
    const keep = sheet.getByRole("radio", { name: "Keep this step's result and go on", exact: true });
    await keep.check();
    const kept = { executionId: "nx-provision-1", mode: "continue", revision: 3 };
    await expect.poll(() => state.plans.at(-1).query).toEqual(kept);
    await expect(failure).toBeVisible();
    await expect(start).toBeDisabled();
    await expect(start).toHaveAttribute("title", "The plan for this choice could not be read. Try again.");
    await expect(keep).toBeChecked();
    await start.click({ force: true });
    // Try again while the server still fails: the same choice is read again, and Start stays off.
    const reads = state.plans.length;
    await retry.click();
    await expect.poll(() => state.plans.length).toBe(reads + 1);
    expect(state.plans.at(-1).query).toEqual(kept);
    await expect(retry).not.toHaveAttribute("aria-disabled", "true");
    await expect(failed.getByRole("alert")).toHaveText(PLAN_FAILED);
    await expect(start).toBeDisabled();
    await expect(keep).toBeChecked();
    expect(state.starts).toEqual([]);

    // The server answers again: Try again reads Keep this step's result, and Start starts exactly that.
    state.planFault = null;
    await retry.click();
    await expect(failed).toHaveCount(0);
    expect(state.plans.at(-1).query).toEqual(kept);
    await expect(sheet.locator('[data-field="rerun-effect"]')).toHaveText("Keeps provision · visit 1's result.");
    await expect(start).toBeEnabled();
    expect(state.starts).toEqual([]);
    await start.click();
    await expect(sheet).toHaveCount(0);
    expect(state.starts).toEqual([{ definitionId: "def-pc", revision: 3, operationId: state.starts[0].operationId,
        rerunFrom: { workflowId: W2, executionId: "nx-provision-1", mode: "continue" } }]);
    expect(errors).toEqual([BAD_GATEWAY, BAD_GATEWAY]);
});

test("H1: plan reads answered out of order: the late answer is dropped, and never stands in for a newer read that failed", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const errors = watchErrors(page);
    const { state, sheet, start, failure, failed, retry } = await openFailureSheet(page);
    const warnings = sheet.locator('[data-field="rerun-warnings"]');
    const revisions = sheet.locator('[data-field="rerun-revision"]');
    const three = revisions.getByRole("radio", { name: /^3\s/ });
    const four = revisions.getByRole("radio", { name: /^4\s/ });
    const keep = sheet.getByRole("radio", { name: "Keep this step's result and go on", exact: true });
    const held = () => { let release; const wait = new Promise((resolve) => { release = resolve; }); return { wait, release }; };
    // The browser has the answer to the plan read `match` picks, and has had time to use it.
    const answered = async (match, release) => {
        const response = page.waitForResponse((item) => {
            const raw = new URL(item.url()).searchParams.get("rerunPlan");
            return raw !== null && match(JSON.parse(raw));
        });
        release();
        await response;
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    };

    // Revision 4's read is slow; revision 3's, asked after it, comes back first. Revision 4's late answer is dropped.
    const slow = held();
    state.planFault = (query) => (query.revision === 4 ? { wait: slow.wait } : null);
    await four.check();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1", mode: "run_again", revision: 4 });
    await expect(start).toBeDisabled();
    await three.check();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1", mode: "run_again", revision: 3 });
    await expect(start).toBeEnabled();
    await answered((query) => query.revision === 4, slow.release);
    await expect(three).toBeChecked();
    await expect(warnings).toHaveCount(0);
    await expect(start).toBeEnabled();

    // Revision 4's read is slow again, and Keep this step's result, asked after it, fails: the late answer does not let Start go.
    const slower = held();
    state.planFault = (query) => (query.mode === "continue" ? { fail: true } : query.revision === 4 ? { wait: slower.wait } : null);
    await four.check();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1", mode: "run_again", revision: 4 });
    await keep.check();
    const kept = { executionId: "nx-provision-1", mode: "continue", revision: 4 };
    await expect.poll(() => state.plans.at(-1).query).toEqual(kept);
    await expect(failure).toBeVisible();
    await expect(start).toBeDisabled();
    await answered((query) => query.revision === 4 && query.mode === "run_again", slower.release);
    await expect(start).toBeDisabled();
    await expect(warnings).toHaveCount(0);
    await expect(four).toBeChecked();
    await expect(keep).toBeChecked();
    expect(state.starts).toEqual([]);

    // Try again reads Keep this step's result on revision 4, whose warning shows; Start sends that.
    state.planFault = null;
    await retry.click();
    await expect(failed).toHaveCount(0);
    await expect(warnings).toHaveText(REV4_WARNING);
    expect(state.plans.at(-1).query).toEqual(kept);
    await expect(start).toBeEnabled();
    await start.click();
    await expect(sheet).toHaveCount(0);
    expect(state.starts).toEqual([{ definitionId: "def-pc", revision: 4, operationId: state.starts[0].operationId,
        rerunFrom: { workflowId: W2, executionId: "nx-provision-1", mode: "continue" } }]);
    expect(errors).toEqual([BAD_GATEWAY]);
});

test("the keyboard: Tab stays in the sheet, Escape closes it and gives focus back", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const errors = watchErrors(page);
    await routeRerun(page);
    const main = await openWorkflow(page, 2);
    const banner = main.locator('[data-action="rerun-from-failure"]');
    await banner.focus();
    await page.keyboard.press("Enter");
    const sheet = sheetOf(page);
    await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText("provision · visit 1");
    await sheet.getByRole("radio", { name: "Supply this step's result and go on", exact: true }).check();
    await expect(sheet.locator('[data-field="rerun-supply"]')).toBeVisible();
    const inside = () => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
    const seen = new Set();
    for (let i = 0; i < 24; i += 1) {
        await page.keyboard.press("Tab");
        expect(await inside(), `Tab ${i + 1} keeps focus in the sheet`).toBe(true);
        seen.add(await page.evaluate(() => document.activeElement?.getAttribute("data-field") || document.activeElement?.getAttribute("data-action")
            || document.activeElement?.textContent?.trim().slice(0, 20)));
    }
    for (const reached of ["rerun-outcome", "rerun-note", "Cancel"]) expect([...seen], reached).toContain(reached);
    for (let i = 0; i < 4; i += 1) {
        await page.keyboard.press("Shift+Tab");
        expect(await inside(), `Shift+Tab ${i + 1} keeps focus in the sheet`).toBe(true);
    }
    // The outcome's own keys: a select keeps Escape for its list only while open; closed, Escape closes the sheet.
    await sheet.locator('[data-field="rerun-note"]').focus();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(banner).toBeFocused();
    expect(errors).toEqual([]);
});

test("the phone sheet: its fields are 16 px and every target is 44 px, in supply and in JSON", async ({ page }) => {
    await page.setViewportSize(PHONE);
    const errors = watchErrors(page);
    await routeRerun(page);
    const main = await openWorkflow(page, 2);
    await main.locator('[data-action="rerun-from-failure"]').click();
    const sheet = sheetOf(page);
    await expect(sheet).toHaveClass(/is-sheet/);
    await sheet.getByRole("radio", { name: "Supply this step's result and go on", exact: true }).check();
    await expect(sheet.locator('[data-field="rerun-supply"]')).toBeVisible();
    await sheet.locator('[data-field="rerun-outcome"]').selectOption("provisioned");
    await sheet.locator('[data-field="rerun-reused"] > summary').click();
    const check = async (what) => {
        const targets = await sheetTargets(sheet);
        expect(targets.some((item) => item.tag === "textarea"), `${what}: a textarea was measured`).toBe(true);
        expect(targets.some((item) => item.tag === "select"), `${what}: a select was measured`).toBe(true);
        for (const label of ["[Fields]", "[JSON]", "[✕]", "[Cancel]"]) expect(targets.some((item) => item.what.endsWith(label)), `${what}: measured ${label}`).toBe(true);
        const small = targets.filter((item) => item.height < 44 - 0.01 || (item.tag === "button" && item.width < 44 - 0.01));
        expect(small, `${what}: under 44 px`).toEqual([]);
        const fields = targets.filter((item) => ["input", "select", "textarea"].includes(item.tag));
        expect(fields.filter((item) => item.fontSize < 16), `${what}: fields under 16 px`).toEqual([]);
        // Nothing in the sheet is wider than it: its body scrolls up and down only.
        const sideways = await sheet.locator(".ps-wf-dialog-body").evaluate((body) => {
            const right = body.getBoundingClientRect().right;
            return { scrollWidth: body.scrollWidth, clientWidth: body.clientWidth,
                past: [...body.querySelectorAll("*")].filter((element) => element.getBoundingClientRect().right > right + 0.5)
                    .map((element) => `${element.tagName.toLowerCase()}.${element.className || element.getAttribute("data-field") || ""}`).slice(0, 6) };
        });
        expect(sideways.scrollWidth, `${what}: the body scrolls sideways (${JSON.stringify(sideways)})`).toBeLessThanOrEqual(sideways.clientWidth + 1);
    };
    await check("fields");
    // The sheet runs edge to edge; its title, Close, body and Cancel | Start keep an inset from the screen's edges.
    const insets = await sheet.evaluate((dialog) => {
        const edge = dialog.getBoundingClientRect();
        return [".ps-modal-title", ".ps-modal-close", ".ps-wf-dialog-sub", '[data-action="rerun-start"]'].map((selector) => {
            const box = dialog.querySelector(selector).getBoundingClientRect();
            return { selector, left: Math.round(box.left - edge.left), right: Math.round(edge.right - box.right) };
        });
    });
    expect(insets.filter((item) => item.left < 12 || item.right < 12), "flush with the screen's edge").toEqual([]);
    await shot(page, "rerun-phone-sheet-fields");
    await sheet.locator('[data-action="rerun-output-json"]').click();
    await expect(sheet.locator('textarea[data-field="rerun-output-json"]')).toBeVisible();
    await check("json");
    // The sheet scrolls between its title and its Cancel | Start, which stay in the window.
    for (const name of ["Cancel", "Start #3"]) {
        const box = await sheet.getByRole("button", { name, exact: true }).boundingBox();
        expect(box.y + box.height, name).toBeLessThanOrEqual(PHONE.height + 0.5);
    }
    expect(await sheet.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth + 1)).toBe(true);
    expect(errors).toEqual([]);
});

for (const themeId of ["workspace-dark", "github-light"]) {
    test(`${themeId}: ✓ Reused and ✎ Supplied, the re-run chip and the Reason read 4.5:1 or more`, async ({ page }) => {
        await page.setViewportSize(DESKTOP);
        const errors = watchErrors(page);
        await routeRerun(page, { rerunDone: true });
        await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: { themeId } } } }));
        const main = await openWorkflow(page, 3);
        await expect(page.locator("html")).toHaveAttribute("data-ps-theme", themeId);
        await inspect(main, "provision", false);
        await page.mouse.move(2, 400);
        const measured = await contrasts(page, [
            '.ps-workflow-node[data-reused="true"] .ps-workflow-node-meta.is-state',
            '.ps-workflow-node[data-supplied="true"] .ps-workflow-node-meta.is-state',
            ".ps-wf-rerun-chip.is-supplied",
            ".ps-wf-provenance.is-supplied .ps-wf-provenance-head",
            '[data-field="supplied-reason"]',
        ]);
        for (const selector of ['[data-reused="true"]', '[data-supplied="true"]', ".ps-wf-rerun-chip", ".ps-wf-provenance-head", "supplied-reason"]) {
            expect(measured.some((item) => item.selector.includes(selector)), `${themeId}: measured ${selector}`).toBe(true);
        }
        expect(measured.filter((item) => item.ratio < 4.5), `${themeId}: under 4.5:1`).toEqual([]);
        // The two kinds read apart: the supplied words are drawn in the theme's own accent, not in the reused muted colour.
        const colour = (selector) => main.locator(selector).first().evaluate((element) => getComputedStyle(element).color);
        expect(await colour('.ps-workflow-node[data-supplied="true"] .ps-workflow-node-meta.is-state'))
            .not.toBe(await colour('.ps-workflow-node[data-reused="true"] .ps-workflow-node-meta.is-state'));
        await shot(page, `rerun-three-${themeId}`);
        // #2 says it was re-run as #3.
        await main.locator('[data-field="rerun-of"]').click();
        await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
        await expect(main.locator('[data-field="reruns"]')).toHaveText("Re-run as #3");
        expect(errors).toEqual([]);
    });
}

// Owner 2026-11-29 (phones only, maximized or not): the Workflow screen's compact header. Two rows (‹, Definition, "#2/2",
// the view icons, maximize; then the state, the actions and Panes), no row of panel tabs, the graph's controls a strip at
// its bottom-right corner with no React Flow label, and no timeline words in Live. Review 07e48acc6 (F1-F8): zoom buttons in
// the strip, one slider length in Live and history, bounded pickers, the lineage in the state's details, the Panes focus.
/** Overflowing rows, and controls a finger uses that are under 44 px, in the Workflow tab's chrome (not the graph's steps). */
const compactChrome = (main) => main.evaluate((tab) => {
    const shown = (element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== "hidden"; };
    const rows = [".ps-wf-tab-head", ".ps-wf-bar.is-run", ".ps-wf-bar.is-def-actions", ".ps-wf-replay"].flatMap((selector) => [...tab.querySelectorAll(selector)])
        .filter(shown);
    const overflow = rows.filter((row) => row.scrollWidth > row.clientWidth + 0.5).map((row) => `${row.className}: ${row.scrollWidth} > ${row.clientWidth}`);
    const small = [];
    const boxes = [];
    for (const row of rows) {
        for (const element of row.querySelectorAll("button, select")) {
            if (!shown(element) || element.closest(".ps-wf-state-pop, [role=menu]")) continue;
            const box = (element.classList.contains("ps-wf-picker-native") ? element.parentElement : element).getBoundingClientRect();
            const name = element.getAttribute("aria-label") || element.textContent.trim();
            if (box.width < 44 - 0.01 || box.height < 44 - 0.01) small.push(`${name}: ${box.width} x ${box.height}`);
            if (box.right > row.getBoundingClientRect().right + 0.5) small.push(`${name}: outside its row`);
            boxes.push({ name, box });
        }
    }
    // No two controls overlap (a faced picker's select lies over its own face only).
    const overlap = [];
    for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
            const a = boxes[i].box, b = boxes[j].box;
            // (A split button's two halves share their 1 px border.)
            if (a.right > b.left + 1.5 && b.right > a.left + 1.5 && a.bottom > b.top + 1.5 && b.bottom > a.top + 1.5) overlap.push(`${boxes[i].name} / ${boxes[j].name}`);
        }
    }
    return { overflow, small, overlap };
});
const CLEAN = { overflow: [], small: [], overlap: [] };

for (const maximized of [false, true]) {
    test(`phone compact header (390 x 844${maximized ? ", maximized" : ""}): two rows, no tab row, Panes opens the sheet at the last pane`, async ({ page }) => {
        await page.setViewportSize(PHONE);
        const errors = watchErrors(page);
        await routeRerun(page);
        const main = await openWorkflow(page, 2);
        const head = main.locator(".ps-wf-tab-head");
        if (maximized) {
            await head.getByRole("button", { name: "Maximize canvas", exact: true }).click();
            await expect(page.locator(".ps-mobile-canvas-layer")).toHaveClass(/is-maximized/);
        }
        // Row one: the Definition and Workflow pickers (their words are their names), the view icons (Definition |
        // Workflows | Run; owner 2026-11-30T03:17Z: no ‹).
        await expect(head.getByRole("button", { name: "Back to Workflows", exact: true })).toHaveCount(0);
        await expect(head.locator('[data-action="show-run"]')).toHaveAttribute("aria-pressed", "true");
        await expect(head.getByRole("combobox", { name: "Definition", exact: true })).toHaveValue("def-pc");
        await expect(head.getByRole("combobox", { name: "Workflow", exact: true })).toHaveValue(W2);
        await expect(head.locator(".ps-wf-picker.is-number .ps-wf-picker-face")).toHaveText("#2/2");
        await expect(head.locator(".ps-wf-picker-label").first()).toHaveCSS("position", "absolute");
        await expect(main.locator('p.ps-wf-line [data-action="back-to-workflows"]')).toHaveCount(0);
        // Row two, right under it: the state (a button named by the whole state) with its time, the actions, Panes.
        const bar = main.locator(".ps-wf-bar.is-run");
        const headBox = await head.boundingBox();
        const barBox = await bar.boundingBox();
        expect(headBox.height).toBeLessThanOrEqual(56);
        expect(barBox.height).toBeLessThanOrEqual(52);
        expect(Math.abs(barBox.y - (headBox.y + headBox.height))).toBeLessThan(1);
        await expect(bar.getByRole("button", { name: /^Failed/ })).toBeVisible();
        for (const name of ["Step re-run", "Run again…"]) await expect(bar.getByRole("button", { name, exact: true })).toBeVisible();
        // No row of panel tabs; Panes controls the sheet, opens it at Node with the focus on its tab, then at the pane shown last.
        await expect(main.getByRole("tablist", { name: "Workflow panel" })).toHaveCount(0);
        const panes = bar.getByRole("button", { name: /^Panes — / });
        await expect(panes).toHaveAttribute("aria-expanded", "false");
        await panes.click();
        const sheet = main.locator(".ps-wf-panel:is(.is-sheet, .is-panes)");
        await expect(sheet).toHaveAttribute("data-panel", "node");
        await expect(panes).toHaveAttribute("aria-expanded", "true");
        expect(await panes.getAttribute("aria-controls")).toBe(await sheet.getAttribute("id"));
        await expect(panelTab(main, "Node")).toBeFocused();
        await panelTab(main, "Log").click();
        await expect(sheet).toHaveAttribute("data-panel", "log");
        await sheet.getByRole("button", { name: /^Close (panes|the panel)$/ }).click();
        await expect(sheet).toHaveCount(0);
        await expect(panes).toBeFocused();
        await panes.click();
        await expect(sheet).toHaveAttribute("data-panel", "log");
        await expect(panelTab(main, "Log")).toBeFocused();
        // Browser Back closes the sheet first, keeps the Workflow, and puts the focus back on Panes.
        await page.goBack();
        await expect(sheet).toHaveCount(0);
        await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
        await expect(panes).toBeFocused();
        // The graph: its controls are one horizontal strip at its bottom-right corner, with zoom; no React Flow label.
        const graph = graphOf(main);
        const controls = graph.getByRole("group", { name: "Graph view" });
        const graphBox = await graph.boundingBox();
        const controlsBox = await controls.boundingBox();
        expect(graphBox.x + graphBox.width - (controlsBox.x + controlsBox.width)).toBeLessThan(24);
        expect(graphBox.y + graphBox.height - (controlsBox.y + controlsBox.height)).toBeLessThan(24);
        expect(controlsBox.width).toBeGreaterThan(controlsBox.height);
        for (const name of ["Zoom out", "Zoom in", "Fit to screen"]) await expect(controls.getByRole("button", { name, exact: true })).toBeVisible();
        await expect(graph.locator(".react-flow__attribution")).toHaveCount(0);
        // The timeline: no words beside the slider; the graph's status says Latest, then Replay with the time and visit.
        const timeline = main.getByRole("group", { name: "Timeline" });
        await expect(timeline.locator(".ps-wf-replay-label")).toHaveCount(0);
        // Review R3-7: the badge is shown; what is read aloud is its own status line.
        const status = graph.locator(".ps-wf-graph-status");
        await expect(status).toHaveText(/^Latest · /);
        await timeline.locator('[data-action="replay-back"]').click();
        await expect(timeline).toHaveAttribute("data-mode", "history");
        await expect(status).toHaveText(/^Replay · \d{2}:\d{2}:\d{2} · \w+ visit \d+ · \d+ newer$/);
        expect(await compactChrome(main)).toEqual(CLEAN);
        // Workflows (one tap) shows the list; Run (one tap) the same Workflow again.
        await head.locator('[data-action="show-workflows"]').click();
        await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
        await head.locator('[data-action="show-run"]').click();
        await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
        await shot(page, `phone-compact-run-${maximized ? "maximized" : "normal"}`);
        expect(errors).toEqual([]);
    });
}

// Review F2: the slider keeps one rectangle in Live and in history, so a drag never changes the track under the finger.
for (const size of [PHONE, { width: 320, height: 640 }]) {
    test(`phone timeline (${size.width} px): the slider keeps its rectangle from Live through a drag into history`, async ({ page }) => {
        await page.setViewportSize(size);
        const errors = watchErrors(page);
        await routeRerun(page);
        const main = await openWorkflow(page, 2);
        const timeline = main.getByRole("group", { name: "Timeline" });
        const range = timeline.locator(".ps-wf-replay-range");
        await expect(timeline).toHaveAttribute("data-mode", "live");
        const rect = async () => { const box = await range.boundingBox(); return [box.x, box.y, box.width, box.height].map((value) => Math.round(value * 10) / 10); };
        const live = await rect();
        expect(live[2]).toBeGreaterThanOrEqual(60);
        const [x, y, width, height] = live;
        await page.mouse.move(x + width - 4, y + height / 2);
        await page.mouse.down();
        await page.mouse.move(x + 4, y + height / 2, { steps: 6 });
        await expect(timeline).toHaveAttribute("data-mode", "history");
        expect(await rect(), "while the finger is down").toEqual(live);
        await page.mouse.up();
        await expect(graphOf(main).locator(".ps-wf-graph-status")).toHaveText(/^Replay · /);
        expect(await rect(), "after the drag").toEqual(live);
        expect(errors).toEqual([]);
    });
}

for (const maximized of [false, true]) {
    test(`phone compact header at 320 x 640${maximized ? ", maximized" : ""}: an active re-run keeps every action, its time, and its lineage one tap away`, async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 640 });
        const errors = watchErrors(page);
        await routeRerun(page, { rerunDone: true, rerunActive: true });
        const main = await openWorkflow(page, 3);
        if (maximized) await main.locator(".ps-wf-tab-head").getByRole("button", { name: "Maximize canvas", exact: true }).click();
        const bar = main.locator(".ps-wf-bar.is-run");
        // Owner 2026-11-30T04:30Z: every action at 320 px, each a 44 px target, the row inside the screen.
        for (const name of ["Pause", "Stop…", "Step re-run", "Run again…", /^Panes — /]) {
            const button = bar.getByRole("button", { name, exact: true });
            await expect(button).toBeVisible();
            const box = await button.boundingBox();
            expect(Math.min(box.width, box.height), `${name}: 44 px`).toBeGreaterThanOrEqual(44 - 0.01);
            expect(box.x + box.width, `${name}: inside the screen`).toBeLessThanOrEqual(320 + 0.5);
        }
        expect(await bar.evaluate((row) => row.scrollWidth <= row.clientWidth + 1), "no overflow").toBe(true);
        // The state: its shape and time are shown, the time whole; the word is its name.
        const state = bar.getByRole("button", { name: /^Running · 2:0\d:\d{2}$/ });
        await expect(state).toBeVisible();
        const chip = state.locator(".ps-wf-state");
        await expect(chip.locator(".ps-wf-state-glyph")).toHaveText("\u25CF");
        const time = chip.locator(".ps-wf-state-time");
        await expect(time).toHaveText(/^ 2:0\d:\d{2}$/);
        const [chipBox, timeBox] = [await chip.boundingBox(), await time.boundingBox()];
        expect(timeBox.width).toBeGreaterThan(20);
        expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(chipBox.x + chipBox.width + 0.5);
        expect(await time.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        expect(await compactChrome(main)).toEqual(CLEAN);
        // The lineage is in the state's details: "Re-run of #2…" opens #2.
        await expect(bar.locator('[data-field="rerun-of"]')).toBeHidden();
        await state.click();
        await expect(state).toHaveAttribute("aria-expanded", "true");
        const details = main.getByRole("group", { name: "Workflow state", exact: true });
        await expect(details).toContainText("Running");
        const source = details.locator('[data-field="rerun-of"]');
        await expect(source).toHaveText("Re-run of #2 · supplied provision · visit 1");
        const sourceBox = await source.boundingBox();
        expect(sourceBox.height).toBeGreaterThanOrEqual(44 - 0.01);
        expect(sourceBox.x + sourceBox.width).toBeLessThanOrEqual(320 + 0.5);
        expect(await source.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), "its words whole").toBe(true);
        // "#3/3" whole: the Definition picker gave way first.
        await expect(main.locator(".ps-wf-tab-head .ps-wf-picker.is-number .ps-wf-picker-face-text")).toHaveText("#3/3");
        expect(await main.locator(".ps-wf-tab-head .ps-wf-picker.is-number .ps-wf-picker-face-text")
            .evaluate((element) => element.scrollWidth <= element.clientWidth + 0.5), "#3/3 not cut").toBe(true);
        await shot(page, `phone-compact-active-rerun-320${maximized ? "-maximized" : ""}`);
        await page.keyboard.press("Escape");
        await expect(details).toBeHidden();
        await expect(state).toBeFocused();
        // Run again… (Full re-run), one tap.
        await bar.getByRole("button", { name: "Run again…", exact: true }).click();
        await expect(page.getByRole("dialog", { name: "Run provision-cluster again", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await state.click();
        await source.click();
        await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
        expect(errors).toEqual([]);
    });
}

test("phone compact header at 320 x 640: Workflow #9999 of 9999 gives way with an ellipsis; no picker overlaps, every target is 44 px", async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 320, height: 640 });
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    // 9,997 older Workflows before #1 and #2, which become #9998 and #9999.
    const [first, second] = state.definition.workflows;
    const fillers = Array.from({ length: 9_997 }, (_, index) => ({ workflowSessionId: `f0000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
        definitionId: "def-pc", revision: 3, runStatus: "completed", createdAt: iso(-700_000), number: index + 1 }));
    state.definition.workflows = [...fillers, { ...first, number: 9_998 }, { ...second, number: 9_999 }];
    await page.route(/\/api\/v1\/.*sessions\/f0000000-/, (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const id = pathname.match(/sessions\/(f0000000-[^/]+)/)[1];
        const answer = (result) => route.fulfill({ json: { ok: true, result } });
        if (pathname.endsWith("/events")) return answer([]);
        if (pathname.endsWith("/workflow")) return answer(null);
        return answer({ sessionId: id, title: "Workflow: provision-cluster", status: "completed", sessionKind: "workflow", parentSessionId: AGENT_ID,
            events: [], messages: [] });
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    const main = workflowTab(page);
    await main.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
    await main.getByRole("button", { name: "Open provision-cluster #9999", exact: true }).click();
    await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
    const head = main.locator(".ps-wf-tab-head");
    const face = head.locator(".ps-wf-picker.is-number .ps-wf-picker-face-text");
    await expect(face).toHaveText("#9999/9999");
    // Cut at its end: the whole number is the picker's tooltip and the select's own value.
    expect(await face.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    await expect(head.getByRole("combobox", { name: "Workflow", exact: true })).toHaveAttribute("title", "Workflow #9999 of 9999");
    await expect(head.getByRole("combobox", { name: "Workflow", exact: true })).toHaveValue(W2);
    expect(await compactChrome(main)).toEqual(CLEAN);
    await shot(page, "phone-compact-9999-320");
    expect(errors).toEqual([]);
});

test("phone compact Definition view and list (390 x 844): YAML, Compare, Start…, Delete… and Panes in row two; the list's Start… in the header", async ({ page }) => {
    await page.setViewportSize(PHONE);
    const errors = watchErrors(page);
    await routeRerun(page);
    await openWorkflow(page, 2);
    const main = workflowTab(page);
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Definition", exact: true }).click();
    await expect(graphOf(main)).toHaveAttribute("data-renderer", "flow");
    const head = main.locator(".ps-wf-tab-head");
    const actions = main.locator(".ps-wf-bar.is-def-actions");
    // Review header-two-rows R3-4: a phone's Rev picker is in row one (as a Workflow's "#2/2"); row two has the actions.
    await expect(head.getByRole("combobox", { name: "Revision", exact: true })).toBeVisible();
    await expect(actions.getByRole("combobox", { name: "Revision", exact: true })).toHaveCount(0);
    for (const name of ["YAML", "Compare", "Start…", "Delete…", /^Panes — /]) await expect(actions.getByRole("button", { name, exact: typeof name === "string" })).toBeVisible();
    await expect(main.locator('[data-field="revision-info"] [data-action="delete"], [data-field="latest-workflow"] [data-action="delete"]')).toHaveCount(0);
    await expect(main.getByRole("tablist", { name: "Workflow panel" })).toHaveCount(0);
    const headBox = await head.boundingBox();
    const actionsBox = await actions.boundingBox();
    expect(Math.abs(actionsBox.y - (headBox.y + headBox.height))).toBeLessThan(1);
    // Panes opens Node (focus on its tab); Compare opens the sheet at Revisions, and Panes then reopens it there.
    const panes = actions.getByRole("button", { name: /^Panes — / });
    await panes.click();
    const sheet = main.locator(".ps-wf-panel:is(.is-sheet, .is-panes)");
    await expect(sheet).toHaveAttribute("data-panel", "node");
    expect(await panes.getAttribute("aria-controls")).toBe(await sheet.getAttribute("id"));
    await expect(panelTab(main, "Node")).toBeFocused();
    await sheet.getByRole("button", { name: /^Close (panes|the panel)$/ }).click();
    await expect(panes).toBeFocused();
    await actions.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(sheet).toHaveAttribute("data-panel", "revisions");
    await sheet.getByRole("button", { name: /^Close (panes|the panel)$/ }).click();
    await panes.click();
    await expect(sheet).toHaveAttribute("data-panel", "revisions");
    await sheet.getByRole("button", { name: /^Close (panes|the panel)$/ }).click();
    expect(await compactChrome(main)).toEqual(CLEAN);
    await shot(page, "phone-compact-definition");
    // Workflows shows the list (owner 2026-11-30T03:17Z: always), whose Start… is in the header; Run shows #2 again.
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
    await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
    await head.locator('[data-action="show-run"]').click();
    await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
    await head.locator('[data-action="show-workflows"]').click();
    await head.getByRole("button", { name: "Start…", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Start provision-cluster", exact: true })).toBeVisible();
    await expect(main.locator(".ps-wf-bar.is-foot")).toHaveCount(0);
    expect(errors).toEqual([]);
});

test("a touch phone's graph strip is − + Fit, with no hand; a desktop keeps its controls at the bottom left and its tab row", async ({ browser }) => {
    const context = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    const errors = watchErrors(page);
    await routeRerun(page);
    let main = await openWorkflow(page, 2);
    let controls = graphOf(main).getByRole("group", { name: "Graph view" });
    await expect(controls.getByRole("button")).toHaveText(["", "", ""]);
    expect(await controls.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label"))))
        .toEqual(["Zoom out", "Zoom in", "Fit to screen"]);
    for (const button of await controls.getByRole("button").all()) {
        const box = await button.boundingBox();
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44 - 0.01);
    }
    await shot(page, "phone-compact-touch-strip");
    expect(errors).toEqual([]);
    await context.close();

    const desktopContext = await browser.newContext({ viewport: DESKTOP });
    const desktop = await desktopContext.newPage();
    const desktopErrors = watchErrors(desktop);
    await routeRerun(desktop);
    main = await openWorkflow(desktop, 2);
    // Owner 2026-11-30T03:17Z: no "Back to Workflows" line on a desktop either; Workflows and Run are icons in the header.
    await expect(main.locator('[data-action="back-to-workflows"]')).toHaveCount(0);
    await expect(main.getByRole("tablist", { name: "Workflow panel" })).toBeVisible();
    await expect(main.getByRole("button", { name: /^Panes — / })).toHaveCount(0);
    await expect(main.locator('[data-action="state-details"]')).toHaveCount(0);
    controls = graphOf(main).getByRole("group", { name: "Graph view" });
    for (const name of ["Zoom in", "Zoom out", "Fit to screen", "Move the graph"]) await expect(controls.getByRole("button", { name, exact: true })).toBeVisible();
    const graphBox = await graphOf(main).boundingBox();
    expect((await controls.boundingBox()).x - graphBox.x).toBeLessThan(24);
    await expect(graphOf(main).locator(".react-flow__attribution")).toHaveCount(1);
    expect(desktopErrors).toEqual([]);
    await desktopContext.close();
});

// Review D1 (owner rule: a control never moves under the pointer): while the run's read is pending, the compact header
// already draws the Re-run split; when the read arrives the same elements stay in the same place.
for (const size of [{ width: 320, height: 640 }, PHONE]) {
    test(`phone compact header (${size.width} px): the Re-run slot keeps its element and rectangle when a slow run read arrives`, async ({ page }) => {
        await page.setViewportSize(size);
        const errors = watchErrors(page);
        const state = await routeRerun(page);
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        await page.route(`**/api/v1/**/sessions/${W2}/workflow**`, async (route) => {
            if (new URL(route.request().url()).searchParams.get("rerunPlan") === null) await gate;
            return route.fallback();
        });
        await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
        const main = workflowTab(page);
        await main.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
        await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
        await main.getByRole("button", { name: "Open provision-cluster #2", exact: true }).click();
        const bar = main.locator(`.ps-wf-body[data-session-id="${W2}"] .ps-wf-bar.is-run`);
        // The read is pending: no failure line yet, and the split is already there.
        await expect(bar).toBeVisible();
        await expect(main.locator('[data-action="rerun-from-failure"]')).toHaveCount(0);
        const slots = ["rerun-step", "run-again-dialog"];
        // Each slot's element is marked once, before the read; after it, the same (marked) elements must be there.
        const measure = (mark) => Promise.all(slots.map((action) => bar.locator(`[data-action="${action}"]`).evaluate((element, set) => {
            if (set) element.dataset.probeBefore = "1";
            const box = element.getBoundingClientRect();
            return { marked: element.dataset.probeBefore ?? null, box: [box.x, box.y, box.width, box.height].map((value) => Math.round(value * 10) / 10) };
        }, mark)));
        for (const action of slots) await expect(bar.locator(`[data-action="${action}"]`)).toBeVisible();
        // Review D5: the pending Step re-run is off, says why, and starts nothing.
        const pending = bar.locator('[data-action="rerun-step"]');
        await expect(pending).toHaveAttribute("aria-disabled", "true");
        await expect(pending).toHaveAttribute("data-title", "Reading this Workflow…");
        const plans = state.plans.length;
        await pending.dispatchEvent("click");
        await expect(sheetOf(page)).toHaveCount(0);
        expect(state.plans.length).toBe(plans);
        // The header has settled (no first-paint movement) before it is measured.
        await expect.poll(async () => {
            const first = JSON.stringify(await measure(false));
            await page.waitForTimeout(150);
            return first === JSON.stringify(await measure(false));
        }).toBe(true);
        const before = await measure(true);
        expect(before.every((slot) => slot.marked === "1")).toBe(true);
        release();
        await expect(main.locator('[data-action="rerun-from-failure"]')).toBeVisible();
        await page.waitForTimeout(300);
        // The same elements (still marked) in the same rectangles.
        expect(await measure(false)).toEqual(before);
        expect(errors).toEqual([]);
    });
}

// UX test 2026-11-30 (a 320 px phone: opening the panes fitted the whole graph into the 120 px left, its nodes 10 x 3 px):
// opening and closing the panes keeps the zoom, and the selected step is moved into view; Fit still shows the whole graph.
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "keeps the zoom" (from packages/app/web, after build).
for (const [name, size] of [["320 x 640", { width: 320, height: 640 }], ["390 x 844", PHONE]]) {
    test(`panes (${name}): opening and closing them keeps the zoom; the selected step stays in view`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true });
        const page = await context.newPage();
        const errors = watchErrors(page);
        await routeRerun(page);
        const main = await openWorkflow(page, 2);
        const graph = graphOf(main);
        const flow = graph.locator(".react-flow").first();
        // The lowest step: the one the shorter graph leaves out of view.
        const lowest = await graph.locator(".ps-workflow-node:not(.is-terminal)").evaluateAll((cards) =>
            cards.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)[0].dataset.nodeId);
        const card = graph.locator(`.ps-workflow-node[data-node-id="${lowest}"]`);
        await card.tap();
        await expect(card).toHaveClass(/\bis-selected\b/);
        const look = async () => {
            const [box, area] = [await card.boundingBox(), await flow.boundingBox()];
            return { width: Math.round(box.width * 10) / 10, height: Math.round(box.height * 10) / 10,
                inView: box.x >= area.x - 0.5 && box.x + box.width <= area.x + area.width + 0.5 && box.y >= area.y - 0.5 && box.y + box.height <= area.y + area.height + 0.5 };
        };
        const before = await look();
        expect(before.inView).toBe(true);
        const panes = main.getByRole("button", { name: /^Panes — Node, Log/ });
        await panes.click();
        await expect(main.locator(".ps-wf-panel.is-panes")).toBeVisible();
        await page.waitForTimeout(400);
        const open = await look();
        expect(open, `${name}: open (before ${JSON.stringify(before)})`).toEqual({ width: before.width, height: before.height, inView: true });
        await main.getByRole("button", { name: "Close panes", exact: true }).click();
        await page.waitForTimeout(400);
        expect(await look(), `${name}: closed`).toEqual({ width: before.width, height: before.height, inView: true });
        // Fit still shows the whole graph (the owner's rule), smaller with the panes open.
        await panes.click();
        await page.waitForTimeout(300);
        await graph.getByRole("button", { name: "Fit to screen", exact: true }).click();
        await expect.poll(async () => (await card.boundingBox()).width).toBeLessThan(before.width);
        expect(errors).toEqual([]);
        await context.close();
    });
}

// Review ux-tester-fixes 3: with nothing selected by the person, the panes keep the latest step in view (never the first
// node the view selects by default); panes opened right after entering Full screen keep the zoom too.
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "nothing selected" (from packages/app/web, after build).
for (const [name, size] of [["320 x 640", { width: 320, height: 640 }], ["390 x 844", PHONE]]) {
    test(`panes (${name}): with nothing selected the latest step stays in view; panes right after Full keep the zoom`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true });
        const page = await context.newPage();
        const errors = watchErrors(page);
        await routeRerun(page, { rerunDone: true, rerunActive: true });
        const main = await openWorkflow(page, 3);
        const graph = graphOf(main);
        const flow = graph.locator(".react-flow").first();
        const latest = graph.locator('.ps-workflow-node[data-current="true"]');
        await expect(latest).toHaveCount(1);
        const look = async (card) => {
            const [box, area] = [await card.boundingBox(), await flow.boundingBox()];
            return { width: Math.round(box.width * 10) / 10, inView: box.x >= area.x - 0.5 && box.x + box.width <= area.x + area.width + 0.5
                && box.y >= area.y - 0.5 && box.y + box.height <= area.y + area.height + 0.5 };
        };
        const before = await look(latest);
        const panes = main.getByRole("button", { name: /^Panes — Node, Log/ });
        await panes.click();
        await expect(main.locator(".ps-wf-panel.is-panes")).toBeVisible();
        await page.waitForTimeout(400);
        expect(await look(latest), `${name}: the latest step, ${await latest.getAttribute("data-node-id")}`).toEqual({ width: before.width, inView: true });
        await panes.click();
        await expect(main.locator(".ps-wf-panel.is-panes")).toHaveCount(0);
        const maximize = main.locator(".ps-wf-tab-head .ps-wf-tab-modes").getByRole("button", { name: /^(Maximize canvas|Full screen canvas)$/ });
        if (await maximize.count()) {
            await maximize.first().click();
            await page.waitForTimeout(250);
            const full = await look(latest);
            await panes.click();
            await page.waitForTimeout(400);
            expect((await look(latest)).width, `${name}: panes ${250} ms after Full`).toBe(full.width);
        }
        expect(errors).toEqual([]);
        await context.close();
    });
}

// Review ux-tester-fixes 2: Back and Forward show each screen the person saw once: the icon of the screen shown adds no
// place, and a Workflow deleted since is no longer a place (the list it leaves is not shown twice).
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "screen the person saw" (from packages/app/web, after build).
test("header: Back and Forward show each screen the person saw once; a deleted Workflow's Run is skipped", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const state = await routeRerun(page, { rerunDone: true });
    await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: { sessionOwnerFilter: { all: true } } } } }));
    await page.route("**/api/v1/bootstrap", (route) => route.fulfill({ json: { ok: true, result: {
        auth: { principal: { provider: "none", subject: "test", email: "test@example.com", displayName: "Test User" },
            authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } },
        workflows: { schema: 1, enabled: true, rerun: true } } } }));
    const main = await openWorkflow(page, 3);
    const views = main.getByRole("group", { name: "Definition, Workflows or Run" });
    const back = page.getByRole("button", { name: /^Back.*\((Alt|Option)\+/ });
    const run3 = main.locator(`.ps-wf-body[data-session-id="${W3}"]`);
    const screen = async () => {
        for (const action of ["show-definition", "show-workflows", "show-run"]) {
            if (await views.locator(`[data-action="${action}"]`).getAttribute("aria-pressed") === "true") return action;
        }
        return null;
    };
    await views.locator('[data-action="show-workflows"]').click();
    await expect.poll(screen).toBe("show-workflows");
    await views.locator('[data-action="show-definition"]').click();
    await expect.poll(screen).toBe("show-definition");
    await views.locator('[data-action="show-definition"]').click();
    await views.locator('[data-action="show-run"]').click();
    await expect(run3).toBeVisible();
    // Delete #3: the list.
    state.definitionsFail = true;
    await page.getByRole("button", { name: "Terminate — stop, cancel or delete this Workflow", exact: true }).click();
    await page.locator('.ps-modal [data-action="delete"]').click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
    await page.waitForTimeout(300);
    // Back: never #3, never the same screen twice in a row.
    const seen = [await screen()];
    for (let press = 0; press < 3 && await back.isEnabled(); press += 1) {
        await back.click();
        await page.waitForTimeout(300);
        expect(await run3.count(), `Back ${press + 1}: not the deleted Workflow`).toBe(0);
        seen.push(await screen());
    }
    expect(seen.slice(0, 3), JSON.stringify(seen)).toEqual(["show-workflows", "show-definition", "show-workflows"]);
});

// UX test 2026-11-30 (a phone: the selected end read as "a slightly brighter circle"): a selected end has the selection's
// 3 px ring and glow around its own ring, painted (counted in the screenshot's pixels, not read from its style).
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "selected end" (from packages/app/web, after build).
test("graph (390 x 844): a selected end paints the selection's ring around its own", async ({ browser }) => {
    const context = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await routeRerun(page);
    const main = await openWorkflow(page, 2);
    const graph = graphOf(main);
    const end = graph.locator(".ps-workflow-node.is-terminal").first();
    const ring = end.locator(".ps-workflow-node-ring");
    const painted = async () => {
        const box = await ring.boundingBox();
        const png = await page.screenshot({ clip: { x: box.x - 10, y: box.y - 10, width: box.width + 20, height: box.height + 20 } });
        return page.evaluate(async (data) => {
            const selected = getComputedStyle(document.documentElement).getPropertyValue("--ps-wf-selected").trim();
            const probe = document.createElement("span");
            probe.style.color = selected;
            document.body.append(probe);
            const [r, g, b] = getComputedStyle(probe).color.match(/\d+/g).map(Number);
            probe.remove();
            const image = new Image();
            image.src = `data:image/png;base64,${data}`;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.width; canvas.height = image.height;
            const context2d = canvas.getContext("2d");
            context2d.drawImage(image, 0, 0);
            const pixels = context2d.getImageData(0, 0, canvas.width, canvas.height).data;
            let count = 0;
            for (let at = 0; at < pixels.length; at += 4) {
                if (Math.abs(pixels[at] - r) + Math.abs(pixels[at + 1] - g) + Math.abs(pixels[at + 2] - b) <= 60) count += 1;
            }
            return count;
        }, png.toString("base64"));
    };
    const plain = await painted();
    await end.tap();
    await expect(end).toHaveClass(/\bis-selected\b/);
    await page.waitForTimeout(200);
    const shown = await painted();
    expect(shown, `selection-coloured pixels: ${plain} plain, ${shown} selected`).toBeGreaterThanOrEqual(Math.max(40, plain * 4));
    // Review ux-tester-fixes 6: selected and focused by the keyboard: the focus outline lies outside the selection's band, which
    // stays whole.
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect.poll(() => end.evaluate((element) => element === document.activeElement && element.matches(":focus-visible"))).toBe(true);
    expect(parseFloat(await ring.evaluate((element) => getComputedStyle(element).outlineOffset))).toBeGreaterThanOrEqual(7);
    const both = await painted();
    expect(both, `selection-coloured pixels: ${shown} selected, ${both} selected and focused`).toBeGreaterThanOrEqual(shown * 0.9);
    await context.close();
});

// Owner 2026-11-30T07:35Z (iPhone, 390 px): "Panes" is an icon toggle; no "← Graph" (× closes the panes); and with the panes
// open the graph stays live: a split, not an overlay, so nothing is inert. Portrait: header, graph (at least 120 px),
// timeline, panes. Sideways (844 x 390): the panes beside the graph, on the right. Tapping a node shows it in the Node pane;
// zoom and Fit move the view; the timeline steps; × and a second Panes close them and give the focus back to Panes; Back
// closes them. Review F5, D2: the panes' tabs are 44 px both ways.
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "panes open" (from packages/app/web, after build).
for (const [name, size] of [["390 x 844", PHONE], ["320 x 640", { width: 320, height: 640 }], ["844 x 390", { width: 844, height: 390 }]]) {
    test(`panes open (${name}): an icon toggle; × closes; the graph, its controls and the timeline stay live beside the panes`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true });
        const page = await context.newPage();
        const errors = watchErrors(page);
        await routeRerun(page);
        const main = await openWorkflow(page, 2);
        const panes = main.getByRole("button", { name: /^Panes — Node, Log/ });
        // An icon only, 44 px, a toggle.
        await expect(panes).toHaveAttribute("aria-expanded", "false");
        // An icon (a tool button: a long-press shows its tooltip), no word beside it.
        await expect(panes).toHaveClass(/ps-workflow-tool-button/);
        await expect(main.locator(".ps-wf-panes-word")).toHaveCount(0);
        const panesBox = await panes.boundingBox();
        expect(Math.min(panesBox.width, panesBox.height)).toBeGreaterThanOrEqual(44 - 0.01);
        await panes.click();
        await expect(panes).toHaveAttribute("aria-expanded", "true");
        const sheet = main.locator(".ps-wf-panel.is-panes");
        await expect(sheet).toBeVisible();
        expect(await panes.getAttribute("aria-controls")).toBe(await sheet.getAttribute("id"));
        // Panes keeps its place.
        const openBox = await panes.boundingBox();
        // (Within its press animation's sub-pixel.)
        expect(Math.abs(openBox.x - panesBox.x) + Math.abs(openBox.y - panesBox.y), JSON.stringify({ panesBox, openBox })).toBeLessThanOrEqual(1.5);
        const tabs = sheet.getByRole("tab");
        await expect(tabs.first()).toBeFocused();
        for (const tab of await tabs.all()) {
            const box = await tab.boundingBox();
            expect(Math.min(box.width, box.height), `${await tab.getAttribute("aria-label")}: 44 px both ways`).toBeGreaterThanOrEqual(44 - 0.01);
        }
        await expect(sheet.getByRole("button", { name: "← Graph" })).toHaveCount(0);
        const close = sheet.getByRole("button", { name: "Close panes", exact: true });
        const closeBox = await close.boundingBox();
        expect(Math.min(closeBox.width, closeBox.height)).toBeGreaterThanOrEqual(44 - 0.01);
        const barBox = await sheet.locator(".ps-wf-panel-bar").boundingBox();
        expect(closeBox.x + closeBox.width, "× at the bar's right end").toBeGreaterThan(barBox.x + barBox.width - 12);
        // Nothing is inert, nothing overlaps; the graph keeps 120 px; its strip and badge are inside it.
        await expect(main.locator("[inert]")).toHaveCount(0);
        const graphArea = main.locator(".ps-wf-main");
        const timeline = main.getByRole("group", { name: "Timeline" });
        const geometry = async () => {
            const [g, t, p, strip, badge] = await Promise.all([graphArea.boundingBox(), timeline.boundingBox(), sheet.boundingBox(),
                main.locator(".ps-workflow-graph-controls").boundingBox(), graphOf(main).locator(".ps-wf-graph-status").boundingBox()]);
            const apart = (a, b) => a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
            const inside = (a, b) => a.x >= b.x - 0.5 && a.y >= b.y - 0.5 && a.x + a.width <= b.x + b.width + 0.5 && a.y + a.height <= b.y + b.height + 0.5;
            return { graph: Math.round(g.height), apart: apart(g, t) && apart(g, p) && apart(t, p), strip: inside(strip, g), badge: inside(badge, g),
                beside: p.x >= g.x + g.width - 0.5, inView: p.y + p.height <= size.height + 0.5 && p.x + p.width <= size.width + 0.5 };
        };
        const shape = await geometry();
        expect(shape, JSON.stringify(shape)).toMatchObject({ apart: true, strip: true, badge: true, inView: true });
        expect(shape.graph).toBeGreaterThanOrEqual(120);
        if (size.width > size.height) expect(shape.beside, "sideways: the panes beside the graph").toBe(true);
        await shot(page, `panes-open-${size.width}x${size.height}`);
        // Review panes-split F1: a tap at the timeline's bottom edge is the timeline's (the panes' handle stays in its box).
        const back = timeline.getByRole("button", { name: "Step back", exact: true });
        const backBox = await back.boundingBox();
        const hit = await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest(".ps-wf-replay")),
            { x: backBox.x + backBox.width / 2, y: backBox.y + backBox.height - 1 });
        expect(hit, "the timeline's bottom edge").toBe(true);
        // Review panes-split F6: the Tab order is the graph's controls, then the timeline, then the panes.
        await graphOf(main).getByRole("button", { name: "Zoom out", exact: true }).focus();
        const order = [];
        for (let press = 0; press < 30; press += 1) {
            const where = await page.evaluate(() => {
                const active = document.activeElement;
                return active?.closest(".ps-wf-panel.is-panes") ? "panes" : active?.closest(".ps-wf-replay") ? "timeline" : active?.closest(".ps-wf-main") ? "graph" : "other";
            });
            if (order.at(-1) !== where) order.push(where);
            if (where === "panes") break;
            await page.keyboard.press("Tab");
        }
        expect(order, "Tab order").toEqual(["graph", "timeline", "panes"]);
        // Review panes-split F6: the panes resize down to the graph's floor (End: the most) and back (Home: the least).
        const handle = sheet.getByRole("separator", { name: "Resize the bottom panel" });
        if (size.width < size.height) {
            await handle.focus();
            await page.keyboard.press("End");
            await expect.poll(async () => Math.round((await graphArea.boundingBox()).height)).toBeLessThanOrEqual(126);
            expect((await graphArea.boundingBox()).height).toBeGreaterThanOrEqual(120 - 0.5);
            await page.keyboard.press("Home");
            // The least (120 px), or less where the room is shorter (the panes give way first).
            await expect.poll(async () => Math.round((await sheet.boundingBox()).height)).toBeLessThanOrEqual(120);
            expect((await graphArea.boundingBox()).height).toBeGreaterThanOrEqual(120 - 0.5);
        } else await expect(handle).toBeHidden();
        // A tap on a node shows it in the Node pane; nothing opens or closes (after Fit, in the smaller graph).
        await graphOf(main).getByRole("button", { name: "Fit to screen", exact: true }).click();
        await page.waitForTimeout(300);
        const head = sheet.locator(".ps-wf-node-head strong");
        for (const id of ["validate", "plan"]) {
            await graphOf(main).getByRole("button", { name: `Inspect ${id}`, exact: true }).tap();
            await expect(head).toHaveText(id);
            await expect(sheet).toBeVisible();
        }
        // Zoom in, zoom out and Fit move the view.
        const view = () => main.locator(".react-flow__viewport").evaluate((element) => element.style.transform);
        for (const control of ["Zoom in", "Zoom out", "Fit to screen"]) {
            const before = await view();
            await graphOf(main).getByRole("button", { name: control, exact: true }).click();
            await expect.poll(view, { message: control }).not.toBe(before);
        }
        // The timeline steps.
        await timeline.getByRole("button", { name: "Step back", exact: true }).click();
        await expect(timeline).toHaveAttribute("data-mode", "history");
        // × closes, and the focus goes back to Panes.
        await close.click();
        await expect(sheet).toHaveCount(0);
        await expect(panes).toBeFocused();
        await expect(panes).toHaveAttribute("aria-expanded", "false");
        // Panes twice: open, then closed.
        await panes.click();
        await expect(sheet).toBeVisible();
        await panes.click();
        await expect(sheet).toHaveCount(0);
        await expect(panes).toBeFocused();
        // Back closes them; review panes-split F2: with the focus on a timeline control too, it goes back to Panes.
        await panes.click();
        await expect(sheet).toBeVisible();
        await back.focus();
        await page.goBack();
        await expect(sheet).toHaveCount(0);
        await expect(panes).toBeFocused();
        await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
        expect(errors).toEqual([]);
        await context.close();
    });
}

// Review panes-split F3: on a phone held sideways (844 x 390), an open, long failure's details scroll in their own box; the
// graph keeps 120 px and the timeline stays in view, panes open or not.
test("panes (844 x 390): a long failure's open details never push the timeline out of view", async ({ browser }) => {
    const size = { width: 844, height: 390 };
    const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    const errors = watchErrors(page);
    const long = `configure stopped: ${"the provider answered with an error that goes on and on ".repeat(30)}`;
    await routeRerun(page, { rerunDone: true, rerunFailed: long });
    const main = await openWorkflow(page, 3);
    await main.locator(".ps-wf-failure-details > summary").click();
    await expect(main.locator(".ps-wf-failure-details")).toHaveAttribute("open", "");
    const timeline = main.getByRole("group", { name: "Timeline" });
    const panes = main.getByRole("button", { name: /^Panes — / });
    // Review panes-split F3, ux-final-rebase F3: maximized (this layout's first look), after a resize, and restored (a
    // shorter tab), panes closed and open: the cap is measured from the room the tab has and settles (the same over many
    // frames); the graph keeps 120 px; the timeline and the zoom strip are in the tab (or, in a tab too short for them, the
    // view scrolls to them) and take a tap.
    const modes = main.locator(".ps-wf-tab-head .ps-wf-tab-modes");
    const hits = async (locator) => {
        await locator.scrollIntoViewIfNeeded();
        const box = await locator.boundingBox();
        return page.evaluate(({ x, y, selector }) => Boolean(document.elementFromPoint(x, y)?.closest(selector)),
            { x: box.x + box.width / 2, y: box.y + box.height / 2, selector: await locator.evaluate((element) => element.getAttribute("data-action") ? `[data-action="${element.getAttribute("data-action")}"]` : `[aria-label="${element.getAttribute("aria-label")}"]`) });
    };
    for (const view of ["first", "resized", "toggled"]) {
        if (view === "resized") {
            await page.setViewportSize({ width: 844, height: 340 });
            await page.waitForTimeout(200);
            await page.setViewportSize(size);
        }
        if (view === "toggled") {
            await modes.getByRole("button", { name: /^(Restore canvas|Exit full screen|Maximize canvas|Full screen canvas)$/ }).first().click();
        }
        for (const open of [false, true]) {
            if (open !== ((await panes.getAttribute("aria-expanded")) === "true")) await panes.click();
            await page.waitForTimeout(250);
            const where = `${view}, ${open ? "panes open" : "panes closed"}`;
            const caps = await main.locator(".ps-wf-failure").evaluate((element) => new Promise((resolve) => {
                const seen = [];
                const step = () => { seen.push(element.style.maxHeight); if (seen.length < 12) requestAnimationFrame(step); else resolve(seen); };
                requestAnimationFrame(step);
            }));
            expect(new Set(caps).size, `${where}: the cap settles (${caps.join(", ")})`).toBe(1);
            const g = await main.locator(".ps-wf-main").boundingBox();
            expect(g.height, `${where}: the graph keeps 120 px`).toBeGreaterThanOrEqual(120 - 0.5);
            expect(await main.locator(".ps-wf-failure").evaluate((element) => element.scrollHeight > element.clientHeight), `${where}: the details scroll`).toBe(true);
            expect(await hits(timeline.getByRole("button", { name: "Step back", exact: true })), `${where}: Step back takes a tap`).toBe(true);
            const [t, tab] = [await timeline.boundingBox(), await main.boundingBox()];
            expect(t.y + t.height, `${where}: the timeline inside the tab`).toBeLessThanOrEqual(tab.y + tab.height + 1);
            expect(await hits(graphOf(main).getByRole("button", { name: "Fit to screen", exact: true })), `${where}: Fit takes a tap`).toBe(true);
        }
    }
    expect(errors).toEqual([]);
    await context.close();
});

// Review panes-split F6: the Definition view's panes are the same split: the graph keeps 120 px, nothing overlaps, its
// strip is inside it, nothing is inert.
for (const [name, size] of [["390 x 844", PHONE], ["844 x 390", { width: 844, height: 390 }]]) {
    test(`panes open in the Definition view (${name}): the same split`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true });
        const page = await context.newPage();
        const errors = watchErrors(page);
        await routeRerun(page);
        const main = await openWorkflow(page, 2);
        await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Definition", exact: true }).click();
        await expect(graphOf(main)).toHaveAttribute("data-renderer", "flow");
        await main.getByRole("button", { name: /^Panes — / }).click();
        const sheet = main.locator(".ps-wf-panel.is-panes");
        await expect(sheet).toBeVisible();
        await expect(main.locator("[inert]")).toHaveCount(0);
        const [g, p, strip] = [await main.locator(".ps-wf-main").first().boundingBox(), await sheet.boundingBox(), await main.locator(".ps-workflow-graph-controls").boundingBox()];
        const apart = (a, b) => a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
        expect(g.height).toBeGreaterThanOrEqual(120 - 0.5);
        expect(apart(g, p)).toBe(true);
        expect(strip.x >= g.x - 0.5 && strip.y >= g.y - 0.5 && strip.x + strip.width <= g.x + g.width + 0.5 && strip.y + strip.height <= g.y + g.height + 0.5).toBe(true);
        await graphOf(main).getByRole("button", { name: "Fit to screen", exact: true }).click();
        await page.waitForTimeout(300);
        await graphOf(main).getByRole("button", { name: "Inspect plan", exact: true }).tap();
        await expect(sheet.locator(".ps-wf-panel-body")).toContainText("plan");
        await sheet.getByRole("button", { name: "Close panes", exact: true }).click();
        await expect(sheet).toHaveCount(0);
        await expect(main.getByRole("button", { name: /^Panes — / })).toBeFocused();
        expect(errors).toEqual([]);
        await context.close();
    });
}

// Review F4: a long failure message never pushes the lineage out of the state's details: the lineage comes first, long
// words break, and the details scroll within the room left (a phone held sideways, 844 x 390, and 320 x 640).
for (const size of [{ width: 844, height: 390 }, { width: 320, height: 640 }]) {
    test(`phone state details (${size.width} x ${size.height}): a long failure keeps the lineage visible and reachable`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true });
        const page = await context.newPage();
        const errors = watchErrors(page);
        const long = `configure stopped: ${"x".repeat(240)} ${"the provider answered with an error that goes on and on ".repeat(12)}`;
        await routeRerun(page, { rerunDone: true, rerunFailed: long });
        const main = await openWorkflow(page, 3);
        const state = main.locator(".ps-wf-bar.is-run").getByRole("button", { name: /^Failed/ });
        await state.click();
        const details = main.getByRole("group", { name: "Workflow state", exact: true });
        await expect(details).toBeVisible();
        const source = details.locator('[data-field="rerun-of"]');
        await expect(source).toBeVisible();
        // Wholly on screen and inside the details' box, before any scrolling.
        const [box, area] = [await source.boundingBox(), await details.boundingBox()];
        expect(box.y + box.height).toBeLessThanOrEqual(Math.min(area.y + area.height, size.height) + 0.5);
        expect(box.x + box.width).toBeLessThanOrEqual(size.width + 0.5);
        // The details fit the room under the row and scroll; nothing runs sideways.
        const fit = await details.evaluate((element) => ({ bottom: element.getBoundingClientRect().bottom, tab: element.closest(".ps-wf-tab").getBoundingClientRect().bottom,
            sideways: element.scrollWidth <= element.clientWidth + 1, overflowY: getComputedStyle(element).overflowY }));
        expect(fit.bottom).toBeLessThanOrEqual(Math.min(fit.tab, size.height) + 0.5);
        expect(fit.sideways).toBe(true);
        expect(fit.overflowY).toBe("auto");
        await shot(page, `phone-state-details-long-${size.width}`);
        await source.click();
        await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
        expect(errors).toEqual([]);
        await context.close();
    });
}

// Review F5 (late mounts) and D3; owner 2026-11-30T07:35Z: the panes cover nothing, so parts that mount after they opened
// (the timeline after a slow run read; the YAML editor after Compare) are live too; nothing is inert.
test("phone panes: a timeline that mounts after a slow run read, and the YAML editor opened under Compare, are not inert", async ({ page }) => {
    await page.setViewportSize(PHONE);
    const errors = watchErrors(page);
    await routeRerun(page);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    // Every read of the Workflow (its events and its run) waits, so its timeline mounts only after the sheet is open.
    await page.route(`**/sessions/${W2}/**`, async (route) => { await gate; return route.fallback(); });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    const main = workflowTab(page);
    await main.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
    await main.getByRole("button", { name: "Open provision-cluster #2", exact: true }).click();
    const timeline = main.getByRole("group", { name: "Timeline" });
    await expect(timeline).toHaveCount(0);
    await main.getByRole("button", { name: /^Panes — / }).click();
    await expect(main.locator(".ps-wf-panel:is(.is-sheet, .is-panes)")).toBeVisible();
    const handle = main.getByRole("separator", { name: "Resize the bottom panel" });
    const most = async () => Number(await handle.getAttribute("aria-valuemax"));
    const before = await most();
    release();
    await expect(timeline).toHaveCount(1);
    // Review panes-split F5: the timeline that mounted takes its room from the panes' limit (End, aria-valuemax).
    await expect.poll(most).toBeLessThan(before);
    expect(await timeline.evaluate((element) => Boolean(element.closest("[inert]")))).toBe(false);
    await main.locator(".ps-wf-panel:is(.is-sheet, .is-panes)").getByRole("button", { name: /^Close (panes|the panel)$/ }).click();
    expect(await timeline.evaluate((element) => Boolean(element.closest("[inert]")))).toBe(false);
    // The Definition view: Compare opens the panes; YAML then mounts the editor beside them, live.
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Definition", exact: true }).click();
    const actions = main.locator(".ps-wf-bar.is-def-actions");
    await actions.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(main.locator('.ps-wf-panel:is(.is-sheet, .is-panes)[data-panel="revisions"]')).toBeVisible();
    await actions.getByRole("button", { name: "YAML", exact: true }).click();
    const yaml = main.locator(".ps-wf-main.ps-wf-yaml");
    await expect(yaml).toHaveCount(1);
    expect(await yaml.evaluate((element) => Boolean(element.closest("[inert]")))).toBe(false);
    await main.locator(".ps-wf-panel:is(.is-sheet, .is-panes)").getByRole("button", { name: /^Close (panes|the panel)$/ }).click();
    expect(await yaml.evaluate((element) => Boolean(element.closest("[inert]")))).toBe(false);
    expect(errors).toEqual([]);
});

test("a tablet (800 x 1000): an open panel leaves the graph and its controls working; nothing is inert", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 1000 });
    const errors = watchErrors(page);
    await routeRerun(page);
    const main = await openWorkflow(page, 2);
    await panelTab(main, "Log").click();
    await expect(main.locator('.ps-wf-panel[data-panel="log"]')).toBeVisible();
    await expect(main.locator("[inert]")).toHaveCount(0);
    // Owner 2026-11-30T07:35Z (review panes-split F4): the tablet's overlay panel has × too, not "← Graph".
    const panel = main.locator('.ps-wf-panel[data-panel="log"]');
    await expect(panel.getByRole("button", { name: "← Graph" })).toHaveCount(0);
    const close = panel.getByRole("button", { name: "Close the panel", exact: true });
    const closeBox = await close.boundingBox();
    expect(Math.min(closeBox.width, closeBox.height)).toBeGreaterThanOrEqual(44 - 0.01);
    // The graph still takes a tap (its node opens in the panel); its view controls and the timeline are not inert.
    for (const control of [graphOf(main).getByRole("group", { name: "Graph view" }), main.getByRole("group", { name: "Timeline" })]) {
        expect(await control.evaluate((element) => Boolean(element.closest("[inert]")))).toBe(false);
    }
    // A trial click runs every check a real one does (visible, enabled, receives the pointer) without changing the view.
    await graphOf(main).getByRole("button", { name: "Inspect validate", exact: true }).click({ trial: true, timeout: 5_000 });
    expect(errors).toEqual([]);
});

// Review D4: a run read that fails leaves the pending Re-run item off, saying so.
test("phone compact header: a failed run read says so on the Re-run item, not Reading", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const errors = [];
    page.on("pageerror", collectPageErrors(errors));
    await routeRerun(page);
    await page.route(`**/api/v1/**/sessions/${W2}/workflow**`, (route) => (new URL(route.request().url()).searchParams.get("rerunPlan") === null
        ? route.fulfill({ status: 502, json: { ok: false, error: { code: "UPSTREAM_UNAVAILABLE", message: "The Workflow store did not answer." } } })
        : route.fallback()));
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    const main = workflowTab(page);
    await main.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
    await main.getByRole("button", { name: "Open provision-cluster #2", exact: true }).click();
    await expect(main.getByRole("alert").filter({ hasText: "This Workflow could not be read" })).toBeVisible();
    const bar = main.locator(".ps-wf-bar.is-run");
    const item = bar.locator('[data-action="rerun-step"]');
    await expect(item).toHaveAttribute("aria-disabled", "true");
    await expect(item).toHaveAttribute("data-title", /^This Workflow could not be read: /);
    expect(errors).toEqual([]);
});

// Owner, 2026-11-29 23:49Z: "I can't scroll this dialog up or down to see the start button ... the same issue with a few
// other dialog boxes on the mobile screen ... make the font on these 1px smaller." Every dialog's body scrolls inside its
// pinned frame, so its main action stays reachable; on a phone the title and ✕ share one row.
// PS_DIALOG_AUDIT=<file>: record each dialog's numbers (an audit, also of the code before the fix) instead of asserting.
const AUDIT = process.env.PS_DIALOG_AUDIT || null;
const audit = [];
test.afterAll(() => { if (AUDIT && audit.length) fs.appendFileSync(AUDIT, `${audit.map((row) => JSON.stringify(row)).join("\n")}\n`); });
/** The dialogs the harness can open, each by its opener; each returns the dialog's locator. */
const DIALOGS = [
    ["Start (12 inputs, 4 models)", { tallStart: true }, async (page) => {
        const main = await openWorkflow(page, 2);
        await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Definition", exact: true }).click();
        await main.locator('[data-action="start"]').filter({ visible: true }).first().click();
        return page.getByRole("dialog", { name: "Start provision-cluster", exact: true });
    }],
    ["Run again", { tallStart: true }, async (page) => {
        const main = await openWorkflow(page, 2);
        await main.locator('[data-action="run-again-dialog"]').filter({ visible: true }).first().click();
        return page.getByRole("dialog", { name: "Run provision-cluster again", exact: true });
    }],
    ["Stop", { rerunDone: true, rerunActive: true }, async (page) => {
        const main = await openWorkflow(page, 3);
        await main.getByRole("button", { name: "Stop…", exact: true }).click();
        return page.getByRole("dialog", { name: /^Stop provision-cluster/ });
    }],
    ["Delete", {}, async (page) => {
        const main = await openWorkflow(page, 2);
        await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Definition", exact: true }).click();
        await main.locator('[data-action="delete"]').filter({ visible: true }).first().click();
        return page.getByRole("dialog", { name: "Delete provision-cluster", exact: true });
    }],
    ["Re-run from here (sheet)", {}, async (page) => {
        const main = await openWorkflow(page, 2);
        await main.locator('[data-action="rerun-from-failure"]').click();
        return sheetOf(page);
    }],
    ["Session filter (list)", {}, async (page) => {
        await toolbarOf(page);
        const direct = page.getByRole("button", { name: /^Filter sessions/ }).filter({ visible: true });
        if (!(await direct.count())) await page.getByRole("button", { name: "Sessions", exact: true }).filter({ visible: true }).first().click();
        await page.getByRole("button", { name: /^Filter sessions/ }).filter({ visible: true }).first().click();
        return page.locator(".ps-modal").filter({ visible: true }).first();
    }],
    ["New session (list)", {}, async (page) => {
        await toolbarOf(page);
        await page.getByRole("button", { name: /^New session/ }).filter({ visible: true }).first().click();
        return page.locator(".ps-modal").filter({ visible: true }).first();
    }],
    ["Theme picker (list)", {}, async (page) => {
        await toolbarOf(page);
        await page.getByRole("button", { name: "Theme", exact: true }).filter({ visible: true }).first().click();
        return page.locator(".ps-modal").filter({ visible: true }).first();
    }],
    // Review D6, D7: the session's own dialogs, from its actions (on a phone, in the Sessions slide-over).
    ["Session Lifecycle", {}, async (page) => {
        await sessionAction(page, /^Terminate — mark completed/);
        return page.locator(".ps-modal").filter({ visible: true }).first();
    }],
    ["Regenerate Context", {}, async (page) => {
        await asAdmin(page);
        await sessionAction(page, /^Manage session/);
        await page.locator(".ps-share-modal").getByRole("button", { name: /^Regenerate context/ }).click();
        return page.locator(".ps-modal").filter({ visible: true }).filter({ has: page.locator("textarea") }).first();
    }],
    ["Link copied", {}, async (page) => {
        await sessionAction(page, /^Copy link — copy a direct link/);
        return page.locator(".ps-link-modal");
    }],
    ["Manage session", {}, async (page) => {
        await asAdmin(page);
        await sessionAction(page, /^Manage session/);
        return page.locator(".ps-share-modal");
    }],
];

/** The viewer is an admin (the stub's bootstrap names no one), so Manage session is on. */
async function asAdmin(page) {
    await page.route("**/api/v1/bootstrap", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.result = { ...json.result, auth: { principal: { provider: "none", subject: "test", email: "test@example.com" }, authorization: { role: "admin", allowed: true } } };
        return route.fulfill({ response, json });
    });
    await page.route(/\/api\/v1\/management\/users(\?|$)/, (route) => route.fulfill({ json: { ok: true, result: [
        { provider: "none", subject: "alice", email: "alice@example.com", displayName: "Alice Example" }] } }));
    await page.route("**/api/v1/sessions/*/access", (route) => route.fulfill({ json: { ok: true, result: {
        canRead: true, canWrite: true, canManage: true, relation: "owner", owner: { provider: "none", subject: "test" } } } }));
}

/** Press one of the active session's actions; on a phone they are in the Sessions slide-over. */
async function sessionAction(page, name) {
    await toolbarOf(page);
    const direct = page.getByRole("button", { name }).filter({ visible: true });
    if (!(await direct.count())) await page.getByRole("button", { name: "Sessions", exact: true }).filter({ visible: true }).first().click();
    await page.getByRole("button", { name }).filter({ visible: true }).first().click();
}

/** The portal with its toolbar in view (a phone held sideways opens the Workflow tab maximized over it). */
async function toolbarOf(page) {
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    await page.getByRole("button", { name: "Theme", exact: true }).first().waitFor({ state: "attached" });
    // The Workflow tab loads lazily (a surface of its own). A phone held sideways opens it maximized over the toolbar: wait
    // for its Restore canvas and use it; then the toolbar takes a click.
    await page.locator(".ps-wf-tab").first().waitFor({ state: "attached", timeout: 10_000 }).catch(() => {});
    const restore = page.getByRole("button", { name: "Restore canvas", exact: true }).filter({ visible: true });
    const size = page.viewportSize();
    if (size && size.width > size.height && size.height <= 500) {
        await restore.first().waitFor({ state: "visible", timeout: 10_000 });
        await restore.first().click();
        await expect(restore).toHaveCount(0);
    } else {
        await page.waitForTimeout(400);
        if (await restore.count()) await restore.first().click();
    }
    await page.locator(".ps-toolbar-button").filter({ visible: true }).first().click({ trial: true, timeout: 5_000 });
}

/**
 * Each dialog's named parts (review D9): its body and the action that must be reachable, on its shell's head, title, ✕
 * and foot. A dialog whose foot only closes it (Session Lifecycle) names its first option. `mustScroll`: the fixture is
 * made to overflow the body, so the body must move and the frame, head and foot stay put.
 */
const PARTS = {
    "Start (12 inputs, 4 models)": [{ ...SHELLS.workflow, action: '[data-action="start-revision"]' }, { mustScroll: true }],
    "Run again": [{ ...SHELLS.workflow, action: '[data-action="run-again"]' }, { mustScroll: true }],
    Stop: [{ ...SHELLS.workflow, action: ".ps-wf-dialog-foot .is-danger" }],
    Delete: [{ ...SHELLS.workflow, action: '[data-action="confirm-delete"]' }],
    "Re-run from here (sheet)": [{ ...SHELLS.workflow, action: '[data-action="rerun-start"]' }],
    "Session filter (list)": [SHELLS.list, { list: true }],
    "New session (list)": [SHELLS.list, { list: true }],
    "Theme picker (list)": [SHELLS.list, { list: true }],
    "Session Lifecycle": [{ ...SHELLS.modal, body: ":scope > .ps-modal-body", action: ":scope > .ps-modal-body button" }],
    "Regenerate Context": [{ ...SHELLS.modal, body: ":scope > .ps-modal-body", action: ":scope > .ps-modal-footer .is-primary" }],
    "Link copied": [{ ...SHELLS.share, body: ":scope > .ps-link-modal-body", action: ".ps-link-modal-body button" }],
    "Manage session": [{ ...SHELLS.share, body: ":scope > .ps-share-modal-body", action: ".ps-manage-regenerate" }],
};

for (const [label, fixture, open] of DIALOGS) {
    for (const [sizeName, size, touch] of DIALOG_SIZES) {
        test(`dialog ${label} at ${sizeName}: its body scrolls and its main action is reachable${touch ? "; title and ✕ on one row" : ""}`, async ({ browser }) => {
            const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
            const page = await context.newPage();
            await routeRerun(page, fixture);
            const dialog = await open(page);
            await expect(dialog).toBeVisible();
            await page.waitForTimeout(300);
            if (touch) await shot(page, `dialog-${label.replace(/\W+/g, "-")}-${sizeName}-top`);
            const [parts, options = {}] = PARTS[label];
            const reach = await dialogReach(dialog, parts);
            if (touch) await shot(page, `dialog-${label.replace(/\W+/g, "-")}-${sizeName}-end`);
            // PS_DIALOG_AUDIT records the numbers too; it never stands in for the assertions.
            if (AUDIT) audit.push({ dialog: label, size: sizeName, ...reach });
            expectDialogContract(expect, label, reach, { ...options, touch });
            await context.close();
        });
    }
}

test("the tall Start dialog: on a phone its body scrolls to Start, the title and ✕ share a row; text is 1 px smaller, inputs 16 px", async ({ browser }) => {
    const sizes = {};
    for (const [sizeName, size, touch] of DIALOG_SIZES) {
        const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        await routeRerun(page, { tallStart: true });
        const dialog = await DIALOGS[0][2](page);
        const body = dialog.locator(".ps-wf-dialog-body");
        const tall = await body.evaluate((element) => ({ sh: element.scrollHeight, ch: element.clientHeight, oy: getComputedStyle(element).overflowY }));
        expect(tall.oy).toBe("auto");
        expect(tall.sh, `${sizeName}: the body is taller than its room, so it scrolls`).toBeGreaterThan(tall.ch);
        await body.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        const start = dialog.locator('[data-action="start-revision"]');
        await expect(start).toBeInViewport({ ratio: 1 });
        await start.hover({ trial: true });
        if (touch) await shot(page, `dialog-start-${sizeName}`);
        sizes[sizeName] = await dialog.evaluate((frame) => {
            const px = (selector) => { const element = frame.querySelector(selector); return element ? parseFloat(getComputedStyle(element).fontSize) : null; };
            const root = getComputedStyle(document.documentElement);
            return { title: px(".ps-modal-title"), text: px(".ps-wf-dialog-sub"), label: px(".ps-wf-label"), button: px(".ps-wf-dialog-foot .ps-mini-button"),
                input: px("input.ps-workflow-input"), base: parseFloat(root.getPropertyValue("--ps-font-size-base")), rem: parseFloat(root.fontSize),
                control: root.getPropertyValue("--ps-control-font-size").trim() };
        });
        await context.close();
    }
    for (const name of ["320x640", "390x844", "844x390"]) {
        const s = sizes[name];
        expect(s.text, name).toBeCloseTo(s.base - 1, 2);
        expect(s.title, name).toBeCloseTo(1.25 * s.rem - 1, 2);
        expect(s.label, name).toBeCloseTo(0.92 * s.base - 1, 2);
        expect(s.button, name).toBeCloseTo((s.control.endsWith("rem") ? parseFloat(s.control) * s.rem : parseFloat(s.control)) - 1, 2);
        expect(s.input, `${name}: inputs stay 16 px or more`).toBeGreaterThanOrEqual(16);
    }
    // The desktop keeps its sizes.
    const desk = sizes["1440x900"];
    expect(desk.text).toBeCloseTo(desk.base, 2);
    expect(desk.title).toBeCloseTo(1.25 * desk.rem, 2);
    expect(desk.label).toBeCloseTo(0.92 * desk.base, 2);
});

// Review D8: Regenerate Context's labels and text box were inline sizes (12 px, 13 px) that neither the phone's 1 px nor
// iOS's 16 px field floor could reach. Session Lifecycle's question is dialog text too.
test("Regenerate Context and Session Lifecycle: on a phone text is 1 px smaller and the text box 16 px; the desktop keeps 12 and 13 px", async ({ browser }) => {
    const sizes = {};
    const regenerate = DIALOGS.find(([label]) => label === "Regenerate Context")[2];
    const lifecycle = DIALOGS.find(([label]) => label === "Session Lifecycle")[2];
    for (const [sizeName, size, touch] of DIALOG_SIZES) {
        const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        await routeRerun(page);
        const question = await (await lifecycle(page)).locator(".ps-modal-body p").evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
        await page.keyboard.press("Escape");
        await expect(page.locator(".ps-modal")).toHaveCount(0);
        const dialog = await regenerate(page);
        sizes[sizeName] = await dialog.evaluate((frame, lifecycleText) => {
            const px = (selector) => { const element = frame.querySelector(selector); return element ? parseFloat(getComputedStyle(element).fontSize) : null; };
            return { label: px(".ps-modal-field-label"), textarea: px("textarea"), select: px("select"), text: px(".ps-modal-body p"), lifecycleText,
                base: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ps-font-size-base")),
                inline: [...frame.querySelectorAll("[style]")].filter((element) => element.style.fontSize).length };
        }, question);
        await context.close();
    }
    for (const name of ["320x640", "390x844", "844x390"]) {
        const s = sizes[name];
        expect(s.label, name).toBe(11);
        expect(s.textarea, `${name}: the text box keeps 16 px, so iOS does not zoom`).toBeGreaterThanOrEqual(16);
        expect(s.select, name).toBeGreaterThanOrEqual(16);
        expect(s.text, name).toBeCloseTo(s.base - 1, 2);
        expect(s.lifecycleText, name).toBeCloseTo(s.base - 1, 2);
    }
    const desk = sizes["1440x900"];
    expect(desk.label).toBe(12);
    expect(desk.textarea).toBe(13);
    expect(desk.text).toBeCloseTo(desk.base, 2);
    expect(desk.lifecycleText).toBeCloseTo(desk.base, 2);
    for (const s of Object.values(sizes)) expect(s.inline, "no inline font size is left in the dialog").toBe(0);
});

// Review D4 (round 4): a first read that the server settles as WORKFLOW_NOT_FOUND (not retried) says so, not "Reading".
test("phone compact header: a Workflow the server does not find says so on the Re-run item, not Reading", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const errors = [];
    page.on("pageerror", collectPageErrors(errors));
    await routeRerun(page);
    await page.route(`**/api/v1/**/sessions/${W2}/workflow**`, (route) => (new URL(route.request().url()).searchParams.get("rerunPlan") === null
        ? route.fulfill({ status: 404, json: { ok: false, error: { code: "WORKFLOW_NOT_FOUND", message: "This session is not a durable Workflow." } } })
        : route.fallback()));
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    const main = workflowTab(page);
    await main.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).getByRole("button", { name: "Workflows", exact: true }).click();
    await main.getByRole("button", { name: "Open provision-cluster #2", exact: true }).click();
    const bar = main.locator(".ps-wf-bar.is-run");
    const item = bar.locator('[data-action="rerun-step"]');
    await expect(item).toHaveAttribute("data-title", "This Workflow was not found, so it cannot be re-run.");
    await expect(item).toHaveAttribute("aria-disabled", "true");
    expect(errors).toEqual([]);
});

// Ruling 2026-11-30 01:07Z: the phone's 1 px smaller dialog text holds in every dialog shell, not only .ps-modal ones;
// fields keep 16 px, and the desktop keeps its sizes.
const FONT_SIZES = DIALOG_SIZES.filter(([name]) => name !== "320x640");
for (const label of ["Link copied", "Manage session"]) {
    for (const [sizeName, size, touch] of FONT_SIZES) {
        test(`dialog shell ${label} at ${sizeName}: ${touch ? "each text 1 px smaller, fields 16 px" : "sizes as before"}`, async ({ browser }) => {
            const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
            const page = await context.newPage();
            await routeRerun(page);
            const dialog = await DIALOGS.find(([name]) => name === label)[2](page);
            await expect(dialog).toBeVisible();
            if (label === "Link copied") {
                // Review D11: the phone cap and padding apply (they follow the base rule); the desktop keeps its own.
                const frame = await dialog.evaluate((element) => ({ cap: parseFloat(/min\(([\d.]+)px/.exec(getComputedStyle(element).maxHeight)?.[1] ?? "NaN") / innerHeight,
                    padding: getComputedStyle(element).paddingTop }));
                expect.soft(frame.cap, "the cap: 82% of the screen's height on a phone, 80% on a desktop").toBeCloseTo(touch ? 0.82 : 0.8, 2);
                expect.soft(frame.padding).toBe(touch ? "12px" : "18px");
            }
            const tabs = label === "Manage session" ? ["General", "Access"] : [null];
            for (const tab of tabs) {
                if (tab) await dialog.getByRole("tab", { name: tab, exact: true }).click();
                if (tab) await expect(dialog.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
                if (tab === "Access") {
                    // Review D12: the directory's suggestions (a name and an email) are measured too.
                    await dialog.getByPlaceholder("Name, email, or id").fill("ali");
                    await expect(dialog.locator(".ps-share-suggestion-email")).toHaveText("alice@example.com");
                }
                const parts = await dialogFontShift(dialog);
                const font = `${label}${tab ? ` · ${tab}` : ""}`;
                if (AUDIT) audit.push({ font, size: sizeName, parts });
                expectPhoneFontShift(expect, `${font}|${sizeName}`, parts, { phone: touch });
            }
            await context.close();
        });
    }
}

// Owner, 2026-11-30T03:17Z: "the four lines in the header of the workflow pane can collapse into 2": the view switch is
// Definition | Workflows | Run (Workflows ALWAYS the list, Run the Workflow shown, off until one was opened), no "Back to
// Workflows" line or ‹, "Rev 3" for "Saved definition revision 3" (the words stay its name), and Re-run on the Workflow's
// row. 03:21Z: "make sure it works/fits well on mobile screens as well": every size below, normal and maximized, in the
// Workflow, the Definition view and the list: two rows, nothing sideways, 44 px targets on touch.
const HEADER_SIZES = [["1440x900", { width: 1440, height: 900 }, false], ["600x900", { width: 600, height: 900 }, false],
    ["390x844", PHONE, true], ["320x640", { width: 320, height: 640 }, true], ["844x390", { width: 844, height: 390 }, true],
    ["800x1000", { width: 800, height: 1000 }, true],
    // Review header-two-rows F6: a touch tablet in the desktop layout; every control in the header's rows is 44 px.
    ["1024x768", { width: 1024, height: 768 }, true]];
/** The sizes whose Workflow tab is the phone's compact one (a phone, a phone held sideways, a 600 px window). */
const COMPACT_SIZES = ["390x844", "320x640", "844x390", "600x900"];

/** The header's two rows, measured: each row's parts on one line, the second right under the first, nothing sideways. */
async function headerRows(main) {
    return main.evaluate((tab) => {
        const line = (row) => {
            const parts = [...row.children].filter((part) => part.getClientRects().length);
            const boxes = parts.map((part) => part.getBoundingClientRect());
            // One line: every part overlaps every other vertically.
            return boxes.every((a) => boxes.every((b) => a.top < b.bottom - 1 && b.top < a.bottom - 1));
        };
        const head = tab.querySelector(":scope > .ps-wf-tab-head");
        const second = head?.nextElementSibling?.matches(".ps-wf-body") ? head.nextElementSibling.querySelector(":scope > .ps-wf-bar") : null;
        const wide = [tab, head, second].filter(Boolean).filter((element) => element.scrollWidth > element.clientWidth + 1)
            .map((element) => `${element.className.split(" ").slice(0, 2).join(".")} ${element.scrollWidth}>${element.clientWidth}`);
        const sideways = wide.length > 0 || document.documentElement.scrollWidth > innerWidth;
        const touchTargets = [...tab.querySelectorAll(":scope > .ps-wf-tab-head button, :scope > .ps-wf-body > .ps-wf-bar:first-child button, :scope > .ps-wf-tab-head .ps-wf-picker-face, :scope > .ps-wf-body > .ps-wf-bar:first-child .ps-wf-picker-face")]
            .filter((element) => element.getClientRects().length && !element.closest(".ps-wf-state-pop, [role=menu]"))
            .map((element) => { const box = element.getBoundingClientRect(); return { name: element.getAttribute("aria-label") || element.textContent.trim().slice(0, 16), w: Math.round(box.width), h: Math.round(box.height) }; });
        return { headOneLine: head ? line(head) : false, second: second ? second.className : null, secondOneLine: second ? line(second) : null,
            secondUnderHead: second ? Math.abs(second.getBoundingClientRect().top - head.getBoundingClientRect().bottom) <= 2 : null,
            sideways, wide, small: touchTargets.filter((target) => target.w < 44 || target.h < 44), backLink: tab.querySelectorAll('[data-action="back-to-workflows"]').length };
    });
}

for (const [sizeName, size, touch] of HEADER_SIZES) {
    for (const maximized of [false, true]) {
        test(`header (${sizeName}${maximized ? ", maximized" : ""}): two rows in the Workflow, the Definition view and the list; Definition | Workflows | Run`, async ({ browser }) => {
            const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
            const page = await context.newPage();
            const errors = [];
            page.on("pageerror", collectPageErrors(errors));
            await routeRerun(page, { rerunDone: true, rerunActive: true });
            await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
            const main = workflowTab(page);
            await main.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
            const views = main.getByRole("group", { name: "Definition, Workflows or Run" });
            const run = views.locator('[data-action="show-run"]');
            // Before any Workflow was opened, Run is there, off, and says how to get one.
            await expect(run).toBeDisabled();
            await expect(run).toHaveAccessibleDescription("Open a Workflow from the list");
            const modes = main.locator(".ps-wf-tab-head .ps-wf-tab-modes");
            const maximize = modes.getByRole("button", { name: /^(Maximize canvas|Full screen canvas)$/ });
            const restore = modes.getByRole("button", { name: /^(Restore canvas|Exit full screen)$/ });
            if (maximized) {
                if (!(await maximize.count())) {
                    // Review header-two-rows F7: a layout that shows the tab maximized already says so with Restore; the
                    // normal case of this size is that same screen.
                    await expect(restore).toBeVisible();
                    test.skip(true, "this layout shows the Workflow tab maximized already (Restore is shown)");
                }
                await maximize.first().click();
                await expect(restore).toBeVisible();
            }
            const compact = COMPACT_SIZES.includes(sizeName);
            await expect(main).toHaveClass(compact ? /\bis-compact\b/ : /^(?!.*\bis-compact\b)/);
            // Review F1: the view icons keep one rectangle in the list, the Workflow and the Definition view.
            const switchBox = async () => { const box = await views.boundingBox(); return [box.x, box.y, box.width, box.height].map((value) => Math.round(value)); };
            await views.locator('[data-action="show-workflows"]').click();
            await main.getByRole("table", { name: "Workflows of provision-cluster" }).getByRole("button", { name: "Open provision-cluster #3", exact: true }).click();
            const body = main.locator(`.ps-wf-body[data-session-id="${W3}"]`);
            await expect(body).toBeVisible();
            await expect(run).toBeEnabled();
            await expect(run).toHaveAttribute("aria-pressed", "true");
            await expect(run).toHaveAccessibleName("Workflow #3 · Running");
            await page.waitForTimeout(300);
            const inRun = await headerRows(main);
            expect(inRun, `${sizeName}: the Workflow's header (wide: ${inRun.wide.join(", ")}; tab ${await main.evaluate((tab) => Math.round(tab.getBoundingClientRect().width))} px)`)
                .toMatchObject({ headOneLine: true, secondOneLine: true, secondUnderHead: true, sideways: false, backLink: 0 });
            expect(inRun.second).toContain("is-run");
            if (touch) expect(inRun.small, "44 px targets on touch").toEqual([]);
            // Review header-two-rows R3-6: the timeline's buttons are 44 px targets on any touch screen (a tablet too).
            if (touch) {
                const timeline = body.getByRole("group", { name: "Timeline" });
                await expect(timeline).toBeVisible();
                const small = await timeline.locator("button").evaluateAll((list) => list.filter((button) => button.getClientRects().length).map((button) => {
                    const box = button.getBoundingClientRect();
                    return box.width < 43.5 || box.height < 43.5 ? `${button.dataset.action} ${Math.round(box.width)}x${Math.round(box.height)}` : null;
                }).filter(Boolean));
                expect(small, `${sizeName}: the timeline's 44 px targets`).toEqual([]);
            }
            const switchInRun = await switchBox();
            // UX test 2026-11-30: the Definition picker keeps one width in the Workflow, the list and the Definition view.
            const definitionWidth = () => main.locator(".ps-wf-tab-head > .ps-wf-picker-group").first().evaluate((element) => Math.round(element.getBoundingClientRect().width));
            const pickerInRun = await definitionWidth();
            if (compact) {
                // Review ux-tester-fixes 5: a wide Workflow number ("#12/12") does not take the Definition picker's room.
                const face = main.locator(".ps-wf-tab-head .ps-wf-picker.is-number .ps-wf-picker-face-text");
                const was = await face.textContent();
                await face.evaluate((element) => { element.textContent = "#12/12"; });
                await page.waitForTimeout(50);
                expect(await definitionWidth(), `${sizeName}: the Definition picker beside "#12/12"`).toBe(pickerInRun);
                expect((await headerRows(main)).sideways, `${sizeName}: "#12/12" runs nothing sideways`).toBe(false);
                await face.evaluate((element, text) => { element.textContent = text; }, was);
            }
            // The Workflow picker: in row one on a phone (its row two is full at 320 px), in the Workflow's row elsewhere.
            const numberPicker = main.getByRole("combobox", { name: "Workflow", exact: true });
            await expect(numberPicker).toHaveCount(1);
            expect(await numberPicker.evaluate((element) => element.closest(".ps-wf-tab-head, .ps-wf-bar")?.classList.contains("ps-wf-tab-head")),
                `${sizeName}: the Workflow picker's row`).toBe(compact);
            // Re-run is on the Workflow's row, not a line of its own.
            const bar = body.locator(":scope > .ps-wf-bar.is-run");
            for (const action of ["rerun-step", "run-again-dialog"]) await expect(bar.locator(`[data-action="${action}"]`)).toBeVisible();
            // "Rev 3" shows; its name keeps the words.
            if (compact) {
                // Review F1: "Rev 3" follows the state while the row has the room; a 320 px phone keeps it in the details.
                const rev = bar.locator(":scope > .ps-wf-bar-lead > .ps-wf-state-wrap + .ps-wf-bar-text.is-rev");
                await expect(rev.locator(".ps-wf-bar-rev")).toHaveText("Rev 3");
                // Review N1: seen, not read; the state's button carries the full words once (its description).
                await expect(rev).toHaveAttribute("aria-hidden", "true");
                await expect(bar.locator('[data-action="state-details"]')).toHaveAccessibleDescription(/Saved definition revision 3/);
                // Shown on the state's line only when the whole state fits beside it; the state is never cut for it.
                const lead = await bar.locator(".ps-wf-bar-lead").evaluate((element) => {
                    const box = element.getBoundingClientRect(), rev = element.querySelector(".is-rev").getBoundingClientRect();
                    const chip = element.querySelector(".ps-wf-state");
                    return { revShown: rev.top >= box.top - 1 && rev.bottom <= box.bottom + 1 && rev.right <= box.right + 1, chipCut: chip.scrollWidth > chip.clientWidth + 1 };
                });
                expect(lead.chipCut, `${sizeName}: the state is whole`).toBe(false);
                // UX test 2026-11-30: row two has row one's inline padding (the state was flush with the edge at 320 px).
                const inset = await bar.evaluate((row) => Math.round(row.querySelector(".ps-wf-bar-lead").getBoundingClientRect().left - row.closest(".ps-wf-tab").getBoundingClientRect().left));
                expect(inset, `${sizeName}: the state's inset`).toBeGreaterThanOrEqual(4);
                // A running Workflow's row is full at 320 px; a phone held sideways has room.
                if (sizeName === "320x640") expect(lead.revShown).toBe(false);
                if (sizeName === "844x390") expect(lead.revShown).toBe(true);
            }
            if (!compact) {
                // UX test 2026-11-30 (1024 x 768 touch): the labels ("Workflow", "Definition") give way before the clock.
                const seen = (locator) => locator.evaluateAll((list) => list.some((element) => {
                    const box = element.getBoundingClientRect(); return box.width > 2 && box.height > 2;
                }));
                if (!(await seen(bar.locator(".ps-wf-bar-clock")))) {
                    expect({ workflow: await seen(bar.locator(".ps-wf-picker-label")), definition: await seen(main.locator(".ps-wf-tab-head .ps-wf-picker-label")) },
                        `${sizeName}: every label goes before the clock`).toEqual({ workflow: false, definition: false });
                }
                await expect(bar.locator(".ps-wf-bar-rev [aria-hidden=true]")).toHaveText("Rev 3");
                await expect(bar.locator(".ps-wf-bar-rev .ps-sr-only")).toHaveText("Saved definition revision 3");
                await expect(bar.locator(".ps-wf-bar-took")).toBeVisible();
                await expect(bar.locator(".ps-wf-bar-text")).toHaveAttribute("title", /^Saved definition revision 3 · started /);
                // The separator keeps its space on both sides: "Rev 3 · 2:04:41", not "Rev 3· 2:04:41".
                const gap = await bar.locator(".ps-wf-bar-took").evaluate((took) => {
                    const dot = document.createRange(); dot.setStart(took.firstChild, 1); dot.setEnd(took.firstChild, 2);
                    let before = took.previousElementSibling;
                    while (before && !before.getClientRects().length) before = before.previousElementSibling;
                    return Math.round(dot.getBoundingClientRect().left - before.getBoundingClientRect().right);
                });
                expect(gap, `${sizeName}: the space before "·"`).toBeGreaterThanOrEqual(3);
                // A long Re-run chip shortens from its end; its start stays in view.
                const chip = bar.locator(".ps-wf-rerun-chip");
                if (await chip.count()) {
                    const clip = await chip.evaluate((el) => {
                        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                        const first = walker.nextNode();
                        const r = document.createRange(); r.setStart(first, 0); r.setEnd(first, 1);
                        return Math.round(r.getBoundingClientRect().left - el.getBoundingClientRect().left);
                    });
                    expect(clip, `${sizeName}: the Re-run chip shows its start`).toBeGreaterThanOrEqual(0);
                }
            } else {
                await expect(bar.locator('[data-action="state-details"]')).toHaveAttribute("title", /Saved definition revision 3/);
            }
            await shot(page, `header-${sizeName}${maximized ? "-max" : ""}-run`);
            // Workflows ALWAYS shows the list (one tap); the Workflow stays remembered, and Run (one tap) brings it back.
            // (Review F8: a phone's state details keep Rev and the full words in every case.)
            if (compact) {
                await bar.locator('[data-action="state-details"]').click();
                const details = bar.getByRole("group", { name: "Workflow state" });
                await expect(details.getByText("Rev 3", { exact: true })).toBeVisible();
                await expect(details.locator(".ps-sr-only")).toHaveText("Saved definition revision 3");
                await page.keyboard.press("Escape");
            }
            await views.locator('[data-action="show-workflows"]').click();
            await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
            await expect(body).toHaveCount(0);
            await expect(run).toHaveAttribute("aria-pressed", "false");
            await expect(run).toBeEnabled();
            const inList = await headerRows(main);
            expect(inList, `${sizeName}: the list's header`).toMatchObject({ headOneLine: true, sideways: false, backLink: 0 });
            expect(await switchBox(), `${sizeName}: the view icons in the list`).toEqual(switchInRun);
            expect(await definitionWidth(), `${sizeName}: the Definition picker in the list`).toBe(pickerInRun);
            if (touch) expect(inList.small).toEqual([]);
            await shot(page, `header-${sizeName}${maximized ? "-max" : ""}-list`);
            await run.click();
            await expect(body).toBeVisible();
            // The Definition view: its Rev picker, YAML, Compare, Start… and Delete… are its second row. Review R3-4: a phone has
            // Rev in row one (as a Workflow has "#2/2"), so its second row keeps every action at 44 px.
            await views.locator('[data-action="show-definition"]').click();
            const actions = main.locator(".ps-wf-body > .ps-wf-bar.is-def-actions");
            const revision = main.getByRole("combobox", { name: "Revision" });
            await expect(revision).toBeVisible();
            expect(await revision.evaluate((element) => element.closest(".ps-wf-tab-head, .ps-wf-bar")?.classList.contains("ps-wf-tab-head")),
                `${sizeName}: Rev's row`).toBe(compact);
            for (const name of ["YAML", "Compare", "Start…", "Delete…"]) await expect(actions.getByRole("button", { name, exact: true })).toBeVisible();
            await page.waitForTimeout(300);
            const inDefinition = await headerRows(main);
            expect(inDefinition, `${sizeName}: the Definition view's header`).toMatchObject({ headOneLine: true, secondOneLine: true, secondUnderHead: true, sideways: false });
            expect(await switchBox(), `${sizeName}: the view icons in the Definition view`).toEqual(switchInRun);
            expect(await definitionWidth(), `${sizeName}: the Definition picker in the Definition view`).toBe(pickerInRun);
            if (touch) expect(inDefinition.small).toEqual([]);
            await shot(page, `header-${sizeName}${maximized ? "-max" : ""}-definition`);
            expect(errors).toEqual([]);
            await context.close();
        });
    }
}

// A Workflow that started on another day shows its date too ("2026-12-26 23:10:32"): the clock gives way, so the row stays
// inside the pane, and "Rev 3", the time taken and the buttons stay whole. (The tests above start theirs two hours ago: that
// is another day only from midnight to about 02:05.)
for (const [sizeName, size, touch] of HEADER_SIZES.filter(([name]) => ["1440x900", "800x1000"].includes(name))) {
    test(`header (${sizeName}): the start of a Workflow of another day gives way, and nothing runs sideways`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        await routeRerun(page, { rerunDone: true, rerunActive: true, activeForSeconds: 90_000 });
        const main = await openWorkflow(page, 3);
        const bar = main.locator(`.ps-wf-body[data-session-id="${W3}"] > .ps-wf-bar.is-run`);
        await expect(bar.locator(".ps-wf-bar-clock")).toHaveText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        await page.waitForTimeout(300);
        const rows = await headerRows(main);
        expect(rows, `${sizeName}: the Workflow's header (wide: ${rows.wide.join(", ")})`).toMatchObject({ headOneLine: true, secondOneLine: true, secondUnderHead: true, sideways: false });
        const parts = await bar.evaluate((row) => {
            const box = (selector) => { const r = row.querySelector(selector).getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
            const [rev, clock, took, actions] = [".ps-wf-bar-rev", ".ps-wf-bar-clock", ".ps-wf-bar-took", ".ps-wf-bar-actions"].map(box);
            return { inOrder: rev.right <= clock.left + 1 && clock.right <= took.left + 1 && took.right <= actions.left + 1, clock: clock.width > 2,
                whole: [".ps-wf-bar-rev", ".ps-wf-bar-took"].every((selector) => { const part = row.querySelector(selector); return part.scrollWidth <= part.clientWidth + 1; }),
                inside: actions.right <= row.getBoundingClientRect().right + 1 };
        });
        expect(parts, `${sizeName}: "Rev 3 · clock · time taken" and the buttons`).toEqual({ inOrder: true, clock: true, whole: true, inside: true });
        await shot(page, `header-another-day-${sizeName}`);
        await context.close();
    });
}

// Owner, 2026-11-30T03:17Z: controls never move between run states: Pause becomes Resume in place, and Re-run (at the
// row's end) keeps its place when the Workflow ends and its state's words change.
for (const [sizeName, size, touch] of HEADER_SIZES.filter(([name]) => ["1440x900", "390x844", "320x640"].includes(name))) {
    test(`header (${sizeName}): Re-run keeps its place from Running to Completed, and Resume takes Pause's place`, async ({ browser }) => {
        const rects = {};
        for (const [stateName, fixture] of [["running", { rerunDone: true, rerunActive: true }], ["paused", { rerunDone: true, rerunPaused: true }], ["completed", { rerunDone: true }]]) {
            const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
            const page = await context.newPage();
            await routeRerun(page, fixture);
            const main = await openWorkflow(page, 3);
            const bar = main.locator(`.ps-wf-body[data-session-id="${W3}"] > .ps-wf-bar.is-run`);
            await expect(bar.locator('[data-action="run-again-dialog"]')).toBeVisible();
            if (stateName !== "completed") await expect(bar.locator(`[data-operation="${stateName === "paused" ? "resume" : "pause"}"]`)).toBeVisible();
            await page.waitForTimeout(300);
            rects[stateName] = await bar.evaluate((row) => {
                const box = (selector) => { const element = row.querySelector(selector); if (!element) return null; const r = element.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map((value) => Math.round(value)); };
                return { rerun: box('[data-action="run-again-dialog"]'), step: box('[data-action="rerun-step"]'), pauseOrResume: box('[data-operation="pause"], [data-operation="resume"]'), stop: box('[data-action="stop-dialog"]') };
            });
            if (sizeName === "390x844" && stateName === "completed") {
                // Review header-two-rows F1: an ended Workflow's row has room for "Rev 3" beside its state at 390 px.
                const revShown = await bar.locator(".ps-wf-bar-lead").evaluate((element) => {
                    const box = element.getBoundingClientRect(), rev = element.querySelector(".is-rev").getBoundingClientRect();
                    return rev.top >= box.top - 1 && rev.bottom <= box.bottom + 1 && rev.right <= box.right + 1;
                });
                expect(revShown, "Rev 3 beside a Completed state at 390 px").toBe(true);
            }
            await context.close();
        }
        expect(rects.completed.rerun, "Re-run's place when the Workflow ends").toEqual(rects.running.rerun);
        expect(rects.completed.step, "Step re-run's place when the Workflow ends").toEqual(rects.running.step);
        expect(rects.paused.pauseOrResume, "Resume where Pause was").toEqual(rects.running.pauseOrResume);
        expect(rects.paused.stop).toEqual(rects.running.stop);
        expect(rects.paused.rerun).toEqual(rects.running.rerun);
    });
}

// Review header-two-rows F7: real pane widths around each word's threshold (720: "Workflow"; 600: "Definition" and "Rev";
// 560: the clock, after every label: UX test 2026-11-30), set by dragging the right column's seam on a desktop, not by the
// window's width alone.
test("header at pane widths around 720, 600 and 560 px: the words give way in order, two rows, nothing sideways", async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1920, height: 900 });
    await routeRerun(page, { rerunDone: true, rerunActive: true });
    const main = await openWorkflow(page, 3);
    const views = main.getByRole("group", { name: "Definition, Workflows or Run" });
    const setWidth = async (target) => {
        for (let attempt = 0; attempt < 6; attempt += 1) {
            const width = (await main.boundingBox()).width;
            if (Math.abs(width - target) <= 6) return width;
            const seam = await page.getByRole("button", { name: "Resize the right column" }).boundingBox();
            const x = seam.x + seam.width / 2 - 3, y = seam.y + seam.height / 2;
            await page.mouse.move(x, y);
            await page.mouse.down();
            await page.mouse.move(x + (width - target) / 2, y, { steps: 4 });
            await page.mouse.move(x + (width - target), y, { steps: 4 });
            await page.mouse.up();
            await page.waitForTimeout(200);
        }
        return (await main.boundingBox()).width;
    };
    const shown = (locator) => locator.evaluate((element) => { const box = element.getBoundingClientRect(); return box.width > 2 && box.height > 2; });
    const bar = main.locator(`.ps-wf-body[data-session-id="${W3}"] > .ps-wf-bar.is-run`);
    const words = async () => ({
        workflow: await shown(bar.locator(".ps-wf-picker-label")),
        clock: await shown(bar.locator(".ps-wf-bar-clock")),
        definition: await shown(main.locator(".ps-wf-tab-head .ps-wf-picker-label")),
        rev: await shown(bar.locator(".ps-wf-bar-rev")), took: await shown(bar.locator(".ps-wf-bar-took")),
    });
    for (const [target, expected] of [[760, { workflow: true, clock: true, definition: true }], [700, { workflow: false, clock: true, definition: true }],
        [580, { workflow: false, clock: true, definition: false }], [540, { workflow: false, clock: false, definition: false }],
        [470, { workflow: false, clock: false, definition: false }]]) {
        const width = await setWidth(target);
        expect(Math.abs(width - target), `the pane reached ${target} px (it is ${width})`).toBeLessThanOrEqual(6);
        await expect(main).not.toHaveClass(/\bis-compact\b/);
        await page.waitForTimeout(200);
        expect(await words(), `${target} px`).toEqual({ ...expected, rev: true, took: true });
        const rows = await headerRows(main);
        expect(rows, `${target} px: the Workflow's header (wide: ${rows.wide.join(", ")})`).toMatchObject({ headOneLine: true, secondOneLine: true, secondUnderHead: true, sideways: false });
        // The view icons stay at row one's end, beside the modes, in the Workflow, the list and the Definition view.
        const box = async () => { const [icons, pane] = [await views.boundingBox(), await main.boundingBox()]; return Math.round(pane.x + pane.width - icons.x); };
        const inRun = await box();
        await views.locator('[data-action="show-workflows"]').click();
        await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
        expect(await box(), `${target} px: the icons in the list`).toBe(inRun);
        await views.locator('[data-action="show-definition"]').click();
        await expect(main.locator(".ps-wf-body > .ps-wf-bar.is-def-actions")).toBeVisible();
        expect(await box(), `${target} px: the icons in the Definition view`).toBe(inRun);
        const inDefinition = await headerRows(main);
        expect(inDefinition, `${target} px: the Definition view's header`).toMatchObject({ headOneLine: true, secondOneLine: true, sideways: false });
        const revLabel = await shown(main.locator(".ps-wf-bar.is-def-actions .ps-wf-picker-label"));
        expect(revLabel, `${target} px: the Definition view's "Rev"`).toBe(expected.definition);
        await views.locator('[data-action="show-run"]').click();
        await expect(bar).toBeVisible();
        await shot(page, `header-pane-${target}`);
    }
});

// UX test 2026-11-30: the Re-run of chip shows the keyboard's focus as the header's tool buttons do (2 px, the accent).
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "chip shows the keyboard" (from packages/app/web, after build).
test("header: the Re-run of chip shows the keyboard's focus as the tool buttons do", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await routeRerun(page, { rerunDone: true });
    const main = await openWorkflow(page, 3);
    const bar = main.locator(`.ps-wf-body[data-session-id="${W3}"] > .ps-wf-bar.is-run`);
    const chip = bar.locator('button[data-field="rerun-of"]');
    await expect(chip).toBeEnabled();
    const ring = (locator) => locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return { focus: element.matches(":focus-visible"), style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor };
    });
    // Reached with the Tab key (WebKit shows :focus-visible for the keyboard's moves, not for a script's focus()).
    const tool = bar.locator(".ps-workflow-tool-button").first();
    await tool.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect.poll(() => tool.evaluate((element) => element === document.activeElement)).toBe(true);
    const toolRing = await ring(tool);
    for (let presses = 0; presses < 8 && !(await chip.evaluate((element) => element === document.activeElement)); presses += 1) {
        await page.keyboard.press("Shift+Tab");
    }
    const chipRing = await ring(chip);
    expect(chipRing, JSON.stringify(chipRing)).toMatchObject({ focus: true, style: "solid", width: "2px", color: toolRing.color });
    const shotFocused = await chip.screenshot();
    await page.evaluate(() => document.activeElement?.blur());
    expect(shotFocused.equals(await chip.screenshot()), "the ring paints").toBe(false);
});

// Review ux-tester-fixes round 3 (B), case 5: a Run shown by selecting the Workflow's row in the session list (nothing kept in
// the tab) is a place keyed on the Workflow it rendered: deleted, Back and Forward never show it again, nor one screen
// twice in a row.
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "session list's row" (from packages/app/web, after build).
test("header: a Run opened from the session list's row is skipped by Back once that Workflow is deleted", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const state = await routeRerun(page, { rerunDone: true });
    await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: { sessionOwnerFilter: { all: true } } } } }));
    await page.route("**/api/v1/bootstrap", (route) => route.fulfill({ json: { ok: true, result: {
        auth: { principal: { provider: "none", subject: "test", email: "test@example.com", displayName: "Test User" },
            authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } },
        workflows: { schema: 1, enabled: true, rerun: true } } } }));
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    const main = workflowTab(page);
    await main.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
    const views = main.getByRole("group", { name: "Definition, Workflows or Run" });
    const back = page.getByRole("button", { name: /^Back.*\((Alt|Option)\+/ });
    const run3 = main.locator(`.ps-wf-body[data-session-id="${W3}"]`);
    const screen = async () => {
        for (const action of ["show-definition", "show-workflows", "show-run"]) {
            if (await views.locator(`[data-action="${action}"]`).getAttribute("aria-pressed") === "true") return action;
        }
        return null;
    };
    // #3 from its row in the session list (its session's row, then its Terminated row, opened first): its Run, nothing
    // chosen in the tab.
    const row3 = page.locator(`.ps-session-list-button[data-session-id="${W3}"]`).first();
    const terminated = page.locator(`.ps-session-list-button[data-session-id="terminated:${AGENT_ID}"]`).first();
    for (let tries = 0; tries < 3 && !(await terminated.isVisible().catch(() => false)) && !(await row3.isVisible().catch(() => false)); tries += 1) {
        await page.locator(`.ps-session-list-button[data-session-id="${AGENT_ID}"] .ps-session-row-content`).first().click();
        await page.waitForTimeout(250);
    }
    if (!(await row3.isVisible().catch(() => false))) await terminated.click();
    await row3.click();
    await expect(run3).toBeVisible();
    await views.locator('[data-action="show-definition"]').click();
    await expect.poll(screen).toBe("show-definition");
    await views.locator('[data-action="show-run"]').click();
    await expect(run3).toBeVisible();
    state.definitionsFail = true;
    await page.getByRole("button", { name: "Terminate — stop, cancel or delete this Workflow", exact: true }).click();
    await page.locator('.ps-modal [data-action="delete"]').click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
    await page.waitForTimeout(300);
    const seen = [await screen()];
    for (let press = 0; press < 3 && await back.isEnabled(); press += 1) {
        await back.click();
        await page.waitForTimeout(300);
        expect(await run3.count(), `Back ${press + 1}: not the deleted Workflow`).toBe(0);
        seen.push(await screen());
    }
    for (let at = 1; at < seen.length; at += 1) expect(seen[at], JSON.stringify(seen)).not.toBe(seen[at - 1]);
});

// Review ux-tester-fixes round 4 (B): a deleted Workflow's Runs are dropped from Back and Forward, but the Definition reached
// from its Run (its row still highlighted) stays a place, under its owner: List → Run #3 → Definition → Run #3, delete #3:
// Back shows the Definition, then the list, never #3.
// Selector: npx playwright test test/e2e/workflow-rerun.spec.mjs -g "Definition reached from" (from packages/app/web, after build).
test("header: the Definition reached from a Run stays a Back stop once that Workflow is deleted", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors = [];
    page.on("pageerror", collectPageErrors(errors));
    const state = await routeRerun(page, { rerunDone: true });
    await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: { sessionOwnerFilter: { all: true } } } } }));
    await page.route("**/api/v1/bootstrap", (route) => route.fulfill({ json: { ok: true, result: {
        auth: { principal: { provider: "none", subject: "test", email: "test@example.com", displayName: "Test User" },
            authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } },
        workflows: { schema: 1, enabled: true, rerun: true } } } }));
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    const main = workflowTab(page);
    await main.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
    const views = main.getByRole("group", { name: "Definition, Workflows or Run" });
    const back = page.getByRole("button", { name: /^Back.*\((Alt|Option)\+/ });
    const run3 = main.locator(`.ps-wf-body[data-session-id="${W3}"]`);
    const screen = async () => {
        for (const action of ["show-definition", "show-workflows", "show-run"]) {
            if (await views.locator(`[data-action="${action}"]`).getAttribute("aria-pressed") === "true") return action;
        }
        return null;
    };
    await views.locator('[data-action="show-workflows"]').click();
    await expect.poll(screen).toBe("show-workflows");
    await main.getByRole("button", { name: "Open provision-cluster #3", exact: true }).click();
    await expect(run3).toBeVisible();
    await views.locator('[data-action="show-definition"]').click();
    await expect.poll(screen).toBe("show-definition");
    await views.locator('[data-action="show-run"]').click();
    await expect(run3).toBeVisible();
    state.definitionsFail = true;
    await page.getByRole("button", { name: "Terminate — stop, cancel or delete this Workflow", exact: true }).click();
    await page.locator('.ps-modal [data-action="delete"]').click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
    await page.waitForTimeout(300);
    const seen = [await screen()];
    for (let press = 0; press < 3 && await back.isEnabled(); press += 1) {
        await back.click();
        await page.waitForTimeout(300);
        expect(await run3.count(), `Back ${press + 1}: not the deleted Workflow`).toBe(0);
        seen.push(await screen());
    }
    expect(seen.slice(0, 3), JSON.stringify(seen)).toEqual(["show-workflows", "show-definition", "show-workflows"]);
    expect(errors).toEqual([]);
});

// Review header-two-rows F2: Run never points at a Workflow that is gone: deleting the one shown leaves the list and Run off.
test("header: deleting the Workflow shown turns Run off (\"Open a Workflow from the list\"); it never reopens a gone Workflow", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors = [];
    page.on("pageerror", collectPageErrors(errors));
    const state = await routeRerun(page, { rerunDone: true });
    const main = await openWorkflow(page, 3);
    const run = main.getByRole("group", { name: "Definition, Workflows or Run" }).locator('[data-action="show-run"]');
    await expect(run).toHaveAccessibleName("Workflow #3 · Completed");
    // Review F2 (round 2): every refresh of the definitions fails from now on, so the cached list still lists #3; the known-gone
    // guard alone keeps #3 out of Run, the list, the Workflow picker and the opener.
    state.definitionsFail = true;
    await page.getByRole("button", { name: "Terminate — stop, cancel or delete this Workflow", exact: true }).click();
    await page.locator('.ps-modal [data-action="delete"]').click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
    await expect(main.locator(`.ps-wf-body[data-session-id="${W3}"]`)).toHaveCount(0);
    await expect(run).toBeDisabled();
    await expect(run).toHaveAccessibleDescription("Open a Workflow from the list");
    await expect(main.getByRole("button", { name: "Open provision-cluster #3", exact: true })).toHaveCount(0);
    await expect(main.getByRole("button", { name: "Open provision-cluster #2", exact: true })).toBeVisible();
    // #2 from the list: its Workflow picker offers #1 and #2, not #3; Run is #2 (#3 never comes back over it).
    await main.getByRole("button", { name: "Open provision-cluster #2", exact: true }).click();
    await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
    const picker = main.getByRole("combobox", { name: "Workflow", exact: true });
    expect(await picker.locator("optgroup option").evaluateAll((options) => options.map((option) => option.value))).toEqual([W2, W1]);
    await expect(run).toHaveAccessibleName("Workflow #2 · Failed");
    await main.getByRole("group", { name: "Definition, Workflows or Run" }).locator('[data-action="show-workflows"]').click();
    await expect(main.getByRole("button", { name: "Open provision-cluster #3", exact: true })).toHaveCount(0);
    await expect(run).toHaveAccessibleName("Workflow #2 · Failed");
    expect(errors).toEqual([]);
});

// Review header-two-rows F4: the Workflow picker's "All Workflows" is the Workflows icon: the list, and Run still returns.
test("header: \"All Workflows\" in the Workflow picker shows the list and keeps Run on the Workflow shown, on a desktop and a phone", async ({ browser }) => {
    for (const [size, touch] of [[{ width: 1440, height: 900 }, false], [PHONE, true]]) {
        const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        await routeRerun(page, { rerunDone: true });
        const main = await openWorkflow(page, 2);
        await main.getByRole("combobox", { name: "Workflow", exact: true }).selectOption("__all__");
        await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
        const run = main.getByRole("group", { name: "Definition, Workflows or Run" }).locator('[data-action="show-run"]');
        await expect(run).toBeEnabled();
        await expect(run).toHaveAccessibleName("Workflow #2 · Failed");
        await expect(main.getByRole("group", { name: "Definition, Workflows or Run" }).locator('[data-action="show-workflows"]')).toHaveAttribute("aria-pressed", "true");
        await run.click();
        await expect(main.locator(`.ps-wf-body[data-session-id="${W2}"]`)).toBeVisible();
        await context.close();
    }
});

// Review header-two-rows F3: Run opens the Workflow as its row in the list does: its row is selected, and Back returns to
// the list.
test("header: Run selects the Workflow's row and is a stop in Back/Forward; Back returns to the list", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await routeRerun(page, { rerunDone: true });
    await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: { sessionOwnerFilter: { all: true } } } } }));
    await page.route("**/api/v1/bootstrap", (route) => route.fulfill({ json: { ok: true, result: {
        auth: { principal: { provider: "none", subject: "test", email: "test@example.com", displayName: "Test User" },
            authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } },
        workflows: { schema: 1, enabled: true, rerun: true } } } }));
    const main = await openWorkflow(page, 3);
    const views = main.getByRole("group", { name: "Definition, Workflows or Run" });
    const row = page.locator(`.ps-session-list-button[data-session-id="${W3}"]`);
    await expect(row).toHaveClass(/\bis-selected\b/);
    await views.locator('[data-action="show-workflows"]').click();
    await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
    await expect(row).not.toHaveClass(/\bis-selected\b/);
    await views.locator('[data-action="show-run"]').click();
    await expect(main.locator(`.ps-wf-body[data-session-id="${W3}"]`)).toBeVisible();
    await expect(row).toHaveClass(/\bis-selected\b/);
    const back = page.getByRole("button", { name: /^Back.*\((Alt|Option)\+/ });
    const forward = page.getByRole("button", { name: /^Forward.*\((Alt|Option)\+/ });
    await back.click();
    await expect(main.getByRole("table", { name: "Workflows of provision-cluster" })).toBeVisible();
    await expect(views.locator('[data-action="show-workflows"]')).toHaveAttribute("aria-pressed", "true");
    await expect(views.locator('[data-action="show-run"]')).toBeEnabled();
    await forward.click();
    await expect(main.locator(`.ps-wf-body[data-session-id="${W3}"]`)).toBeVisible();
    await expect(views.locator('[data-action="show-run"]')).toHaveAttribute("aria-pressed", "true");
});

// Owner 2026-11-30T04:30Z: selecting a node (a click, a second click, a tap, Enter) never opens the panel, in the run graph
// and the Definition graph; the panel opens from its icon tabs (Panes on a phone), and an open Node panel follows the
// selection. The timeline: five icons that never move, off where they cannot act, and the graph's status (Live, Latest,
// Replay) clear of the fitted graph. The Definition view: two rows, its words on the second.
for (const [sizeName, size, touch] of [["1440x900", { width: 1440, height: 900 }, false], ["390x844", PHONE, true], ["320x640", { width: 320, height: 640 }, true]]) {
    test(`batch 04:30Z (${sizeName}): selection never opens the panel; icon tabs; the timeline's icons and the graph's status`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        const errors = watchErrors(page);
        await routeRerun(page, { rerunDone: true });
        const main = await openWorkflow(page, 3);
        const graph = graphOf(main);
        const panel = main.locator(".ps-wf-panel[data-panel]");
        const card = id => graph.getByRole("button", { name: `Inspect ${id}`, exact: true });
        await card("plan").click();
        await card("plan").click();
        await card("validate").focus();
        await page.keyboard.press("Enter");
        await expect(card("validate")).toHaveAttribute("aria-pressed", "true");
        await expect(panel).toHaveCount(0);
        // The icon tabs: each named by its word, its hint the description, pressed when shown.
        await openWorkflowPanel(main, "Node");
        const tabs = main.getByRole("tablist", { name: "Workflow panel" });
        const node = tabs.getByRole("tab", { name: "Node", exact: true });
        await expect(node).toHaveAttribute("aria-selected", "true");
        await expect(node).toHaveAccessibleDescription("the selected node's details");
        await expect(tabs.getByRole("tab", { name: "Log", exact: true })).toHaveAccessibleDescription("what the Workflow did, line by line");
        await expect(main.locator(".ps-wf-node-head strong")).toHaveText("validate");
        if (!touch) {
            // An open Node panel shows the node selected next.
            await card("plan").click();
            await expect(main.locator(".ps-wf-node-head strong")).toHaveText("plan");
            await tabs.getByRole("tab", { name: "Node", exact: true }).click();
        } else await main.getByRole("button", { name: /^Close (panes|the panel)$/ }).click();
        await expect(panel).toHaveCount(0);
        // The timeline: Full rewind, Step back, Play, Step forward, Full forward, then the slider, in one row that never moves.
        const timeline = main.getByRole("group", { name: "Timeline" });
        const names = await timeline.getByRole("button").evaluateAll((list) => list.map((button) => button.getAttribute("aria-label")));
        expect(names).toEqual(["Full rewind", "Step back", "Play", "Step forward", "Full forward"]);
        const rects = async () => timeline.getByRole("button").evaluateAll((list) => list.map((button) => { const r = button.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y)]; }));
        const atLatest = await rects();
        for (const name of ["Step forward", "Full forward"]) await expect(timeline.getByRole("button", { name, exact: true })).toBeDisabled();
        // Review R3-7: the badge is shown; what is read aloud is its own status line.
        const status = graph.locator(".ps-wf-graph-status");
        await expect(status).toHaveText(/^Latest · /);
        const range = await timeline.locator('input[type="range"]').boundingBox();
        expect(range.width, "the slider keeps 60 px or more").toBeGreaterThanOrEqual(60);
        expect(await timeline.evaluate((row) => row.scrollWidth <= row.clientWidth + 1), "one row, nothing sideways").toBe(true);
        if (touch) for (const button of await timeline.getByRole("button").all()) {
            const box = await button.boundingBox();
            expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44 - 0.01);
        }
        // Full rewind: the first step; Full rewind and Step back are off there, the others on, and nothing moved.
        await timeline.getByRole("button", { name: "Full rewind", exact: true }).click();
        await expect(timeline).toHaveAttribute("data-mode", "history");
        await expect(status).toHaveText(/^Replay · \d{2}:\d{2}:\d{2} · validate visit 1 · \d+ newer$/);
        await expect(status).toHaveAttribute("data-mode", "replay");
        for (const name of ["Full rewind", "Step back"]) await expect(timeline.getByRole("button", { name, exact: true })).toBeDisabled();
        for (const name of ["Play", "Step forward", "Full forward"]) await expect(timeline.getByRole("button", { name, exact: true })).toBeEnabled();
        expect(await rects()).toEqual(atLatest);
        // Fit keeps the graph below the status.
        await graph.getByRole("button", { name: "Fit to screen", exact: true }).click();
        await page.waitForTimeout(400);
        const statusBox = await status.boundingBox();
        const tops = await graph.locator(".ps-workflow-node").evaluateAll((list) => list.map((element) => element.getBoundingClientRect().top));
        expect(Math.min(...tops), "no step under the status after Fit").toBeGreaterThanOrEqual(statusBox.y + statusBox.height - 0.5);
        // Full forward: Latest again.
        await timeline.getByRole("button", { name: "Full forward", exact: true }).click();
        await expect(status).toHaveText(/^Latest · /);
        // The Definition view: two rows; its words on the second, none on a line of their own.
        await main.getByRole("group", { name: "Definition, Workflows or Run" }).locator('[data-action="show-definition"]').click();
        const row = main.locator(".ps-wf-body > .ps-wf-bar.is-def-actions");
        await expect(row.locator('[data-field="revision-info"]')).toHaveCount(1);
        await expect(main.locator(".ps-wf-body > .ps-wf-line.ps-wf-info")).toHaveCount(0);
        await expect(row.locator('[data-field="revision-info"]')).toHaveAttribute("title", /^by the session · .+ · version 1\.\d\.0 · (newest|older)$/);
        await card("plan").click();
        await expect(main.locator(".ps-wf-panel[data-panel]")).toHaveCount(0);
        expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), "the second row: nothing sideways").toBe(true);
        expect(errors).toEqual([]);
        await context.close();
    });
}
