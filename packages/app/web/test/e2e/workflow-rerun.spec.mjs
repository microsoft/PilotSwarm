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
import { collectPageErrors } from "./page-errors.mjs";

const AGENT_ID = "11111110-2222-3333-4444-555555555557";
const W1 = "d1111111-2222-3333-4444-555555555555";
const W2 = "d2222222-2222-3333-4444-555555555555";
const W3 = "d3333333-2222-3333-4444-555555555555";
const SHOTS = process.env.PS_E2E_SHOT_DIR || null;
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const now = Date.now();
const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const SESSION = { sessionId: AGENT_ID, title: "Cluster provisioner", status: "idle", model: "test:test-model", createdAt: now - 900_000, updatedAt: now - 60_000 };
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

test.describe("phone decision graph", () => {
    test.use({ viewport: PHONE, hasTouch: true, isMobile: true });

    test("the Nodes list replaces the graph and every row can be tapped", async ({ page }) => {
        await routeRerun(page, { decision: true });
        const main = await openWorkflow(page, 2);
        const graph = main.getByRole("group", { name: "Workflow graph" });
        const nodes = graph.locator(".react-flow__node");
        await expect(nodes).toHaveCount(STATES.length);
        const decision = graph.locator('.ps-workflow-node[data-node-id="provision"]');
        await expect(decision).toBeVisible();

        await graph.getByRole("button", { name: "Nodes list" }).tap();
        const list = graph.getByRole("list", { name: "Workflow nodes" });
        const rows = list.getByRole("button");
        await expect(rows).toHaveCount(STATES.length);
        await expect(decision, "the graph must not paint behind the Nodes list").toBeHidden();
        for (const row of await rows.all()) {
            await row.scrollIntoViewIfNeeded();
            expect(await row.evaluate(el => {
                const { x, y, width, height } = el.getBoundingClientRect();
                return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
            }), await row.getAttribute("aria-label")).toBe(true);
        }

        await graph.getByRole("button", { name: "Graph view" }).tap();
        await expect(list).toBeHidden();
        await expect(decision).toBeVisible();
    });
});

/**
 * The session, its definition provision-cluster (revision 3 by the session, 4 by Affan Dar; #1 completed and #2 failed with
 * provision timed out, both on revision 3) and the routes, each recorded: plan reads (`plans`: their raw URLs and queries) and
 * Starts (`starts`). Start refuses a supplied resourceId that is not an ARM id with 422 RERUN_SUPPLIED_RESULT_INVALID and
 * its problems, and otherwise starts #3 (W3), a re-run that reused validate and plan and was supplied provision.
 * `rerunDone`: #3 is there from the start. `holdStart`: a promise each Start's answer waits for. `planFault`: a function of a
 * plan read's query giving what its answer waits for (`wait`, a promise) and whether it then fails with 502 (`fail`).
 */
async function routeRerun(page, { rerunDone = false, decision = false, rerunOrigin = null, failureMessage = "provision timed out after 300 s." } = {}) {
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
        state.definition.workflows.push({ workflowSessionId: W3, definitionId: "def-pc", revision: 3, runStatus: "completed", createdAt: iso(-100_000) });
        state.rows.push({ sessionId: W3, title: "Workflow: provision-cluster", status: "completed", sessionKind: "workflow", parentSessionId: AGENT_ID,
            createdAt: now - 100_000, updatedAt: now - 90_000 });
    };
    if (rerunDone) start({ outcome: "provisioned", output: { resourceId: GOOD_ID, objectId: OBJECT_ID }, note: WHY });
    const graph = { revision: 3, initial: "validate", states: decision ? STATES.map(state => state.id === "provision"
        ? { id: state.id, type: "decision", question: { type: "choice", instructions: "Who owns this?", criteria: { engineering: "Engineering" } },
            next: { engineering: "configure", uncertain: "failed" } }
        : state) : STATES };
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
                        errorPreview: JSON.stringify({ code: "timed_out", message: failureMessage }) }),
                ],
                inbox: [], outbox: [] },
            ...(state.supplied ? { reruns: [{ workflowId: W3, runId: `run-${W3}`, mode: "supply", fromExecutionId: "nx-provision-1", status: "completed",
                createdAt: iso(-100_000) }] } : {}) }),
        [W3]: () => {
            const supplied = state.supplied;
            return { ...base(W3), runs: [{ runId: `run-${W3}`, mode: "live", status: "completed", revision: 3, outcome: "succeeded" }],
                run: { runId: `run-${W3}`, mode: "live", status: "completed", outcome: "succeeded", terminalState: "done", output: null, error: null,
                    kvRevision: 1, kv: "{}", inputs: { server: "pg1" },
                    rerunOf: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-provision-1", mode: "supply", stateId: "provision", visit: 1, revision: 3,
                        ...rerunOrigin },
                    nodeExecutions: [
                        row("validate", 1, { enteredAt: at(1, t2), endedAt: at(2, t2), outputPreview: '{"ok":true}',
                            reused: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-validate-1", reusedAt: at(0, t3) } }),
                        row("plan", 1, { predecessorId: "nx-validate-1", enteredAt: at(3, t2), endedAt: at(5, t2), outputPreview: '{"sku":"D4s"}',
                            reused: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-plan-1", reusedAt: at(0, t3) } }),
                        row("provision", 1, { predecessorId: "nx-plan-1", enteredAt: at(1, t3), endedAt: at(1, t3), outcome: supplied.outcome,
                            outputPreview: JSON.stringify(supplied.output),
                            supplied: { from: { workflowId: W2, runId: `run-${W2}`, executionId: "nx-provision-1" }, by: { kind: "user", name: "Affan Dar" },
                                note: supplied.note, at: at(1, t3) } }),
                        row("configure", 1, { predecessorId: "nx-provision-1", enteredAt: at(2, t3), endedAt: at(8, t3), outcome: "configured" }),
                        row("done", 1, { predecessorId: "nx-configure-1", enteredAt: at(9, t3), endedAt: at(9, t3), outcome: "succeeded" }),
                    ],
                    inbox: [], outbox: [] } };
        },
    };
    const events = {
        [W2]: () => [
            { sessionId: W2, seq: 1, eventType: "workflow.started", createdAt: at(0, t2), data: { runId: `run-${W2}`, mode: "live", revision: 3,
                definitionHash: `h-${W2}`, irSha256: "ir", name: "provision-cluster", version: "1.2.0", initial: "validate", states: STATES } },
            { sessionId: W2, seq: 2, eventType: "workflow.failed", createdAt: at(307, t2), data: { runId: `run-${W2}`, stateId: "provision", outcome: null,
                error: { code: "timed_out", message: failureMessage } } },
        ],
        [W3]: () => {
            const data = (stateId, extra = {}) => ({ runId: `run-${W3}`, nodeExecutionId: `nx-${stateId}-1`, stateId, scopeId: "root", ordinal: 1, type: "script", ...extra });
            const reused = (stateId, seq) => ({ sessionId: W3, seq, eventType: "workflow.state_reused", createdAt: at(0, t3), data: data(stateId, {
                outcome: "ok", resultKind: "business", reusedFrom: { workflowId: W2, runId: `run-${W2}`, executionId: `nx-${stateId}-1` } }) });
            return [
                { sessionId: W3, seq: 1, eventType: "workflow.started", createdAt: at(0, t3), data: { runId: `run-${W3}`, mode: "live", revision: 3,
                    definitionHash: `h-${W3}`, irSha256: "ir", name: "provision-cluster", version: "1.2.0", initial: "validate", states: STATES } },
                reused("validate", 2), reused("plan", 3),
                { sessionId: W3, seq: 4, eventType: "workflow.state_supplied", createdAt: at(1, t3), data: data("provision", { outcome: state.supplied.outcome,
                    resultKind: "business", by: { kind: "user", provider: "dev", subject: "affan", displayName: "Affan Dar" }, note: state.supplied.note,
                    suppliedAt: at(1, t3) }) },
                { sessionId: W3, seq: 5, eventType: "workflow.state_started", createdAt: at(2, t3), data: data("configure", { step: 4, kvRevision: 1 }) },
                { sessionId: W3, seq: 6, eventType: "workflow.state_completed", createdAt: at(8, t3), data: data("configure", { step: 4, outcome: "configured",
                    resultKind: "business", durationMs: 6000 }) },
                { sessionId: W3, seq: 7, eventType: "workflow.completed", createdAt: at(9, t3), data: { runId: `run-${W3}`, name: "provision-cluster",
                    stateId: "done", outcome: "succeeded" } },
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
        if (pathname.endsWith(`/sessions/${AGENT_ID}/workflow-definitions`) && req.method() === "GET") return answer([view()]);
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
        if (pathname.includes(`/sessions/${AGENT_ID}/events`)) return answer([]);
        if (pathname.endsWith(`/sessions/${AGENT_ID}`)) return answer({ ...SESSION, events: [], messages: [] });
        for (const item of state.rows) {
            if (pathname.endsWith(`/sessions/${item.sessionId}/workflow`) && req.method() === "GET") {
                const rerunPlan = url.searchParams.get("rerunPlan");
                if (rerunPlan !== null) {
                    const query = JSON.parse(rerunPlan);
                    state.plans.push({ url: req.url(), query });
                    const fault = state.planFault?.(query) ?? null;
                    if (fault?.wait) await fault.wait;
                    if (fault?.fail) return refuse(502, "UPSTREAM_UNAVAILABLE", PLAN_FAILED);
                    return answer({ ...models[item.sessionId](), rerunPlan: planFor(query, decision) });
                }
                return answer(models[item.sessionId]());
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
    page.on("console", (message) => { if (message.type() === "error") errors.push(`console: ${message.text()}`); });
    return errors;
}

/** The session's Workflow tab, its Workflows view, and Workflow #`number` open. */
async function openWorkflow(page, number) {
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT_ID}`);
    const shown = page.locator(".ps-wf-tab").filter({ visible: true }).first();
    await shown.waitFor({ state: "visible", timeout: 10_000 }).catch(() => page.getByRole("button", { name: /^Workflow( —|$)/ }).click());
    const main = workflowTab(page);
    await expect(main).toHaveAttribute("data-session-definitions", "true");
    await main.getByRole("group", { name: "Definition or Workflows" }).getByRole("button", { name: "Workflows", exact: true }).click();
    await main.getByRole("table", { name: "Workflows of provision-cluster" }).getByRole("button", { name: `Open provision-cluster #${number}`, exact: true }).click();
    await expect(main.locator(`.ps-wf-body[data-session-id="${{ 1: W1, 2: W2, 3: W3 }[number]}"]`)).toBeVisible();
    await expect(graphOf(main)).toHaveAttribute("data-renderer", "flow");
    return main;
}

/** A step's Node panel: a click on a desktop; on a phone a tap selects it and a second tap opens the panel as a sheet. */
async function inspect(main, id, phone) {
    const card = graphOf(main).getByRole("button", { name: `Inspect ${id}`, exact: true });
    await card.click();
    if (phone) {
        const sheet = main.locator(".ps-wf-panel.is-sheet");
        if (!(await sheet.waitFor({ state: "visible", timeout: 500 }).then(() => true, () => false))) {
            await expect(card).toHaveAttribute("aria-pressed", "true");
            await card.click();
        }
        await expect(sheet).toBeVisible();
    }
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

    // The Node panel: a visit before the failure.
    const panel = await inspect(main, "plan", false);
    const fromNode = panel.locator('[data-action="rerun-from-node"]');
    await expect(fromNode).toBeEnabled();
    await expect(fromNode).toHaveAttribute("data-execution", "nx-plan-1");
    await fromNode.click();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-plan-1" });
    await expect(sheet.locator('[data-field="rerun-from"]')).toHaveText("plan · visit 1");
    await expect(sheet.getByRole("radio", { name: "Keep this step's result and go on", exact: true })).toBeChecked();
    await expect(sheet.getByRole("radio", { name: "Supply this step's result and go on", exact: true })).toHaveCount(0);
    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sheet).toHaveCount(0);

    // The timeline: Live offers nothing; a visit shown in history does.
    const timeline = main.getByRole("group", { name: "Timeline" });
    await expect(timeline.locator('[data-action="rerun-from-timeline"]')).toHaveCount(0);
    await timeline.locator('[data-action="replay-back"]').click();
    await expect(timeline).toHaveAttribute("data-mode", "history");
    const fromTimeline = timeline.locator('[data-action="rerun-from-timeline"]');
    await expect(fromTimeline).toBeEnabled();
    await fromTimeline.click();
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
    const fromNode = panel.locator('[data-action="rerun-from-node"]');
    await expect(fromNode).toBeEnabled();
    expect((await fromNode.boundingBox()).height).toBeGreaterThanOrEqual(44 - 0.01);
    await fromNode.click();
    await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1" });
    await expect(sheet).toHaveClass(/is-sheet/);
    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await main.getByRole("button", { name: "← Graph", exact: true }).click();
    const timeline = main.getByRole("group", { name: "Timeline" });
    await timeline.locator('[data-action="replay-back"]').click();
    await expect(timeline).toHaveAttribute("data-mode", "history");
    await expect(main.locator('[data-action="rerun-from-timeline"]')).toHaveCount(0);
    expect(errors).toEqual([]);
});

// Owner bug 3 (build 4.2): from Live, Step back pressed three times where the pointer rests steps back three times; Step on
// likewise; the bar, the transport and the slider keep their boxes in Live and in history.
for (const [label, viewport, touch] of [["desktop", DESKTOP, false], ["narrow desktop 640", { width: 640, height: 800 }, false], ["phone", PHONE, true]]) {
    test.describe(`bug 3, ${label}`, () => {
        test.use({ viewport, hasTouch: touch, isMobile: touch });
        test(`bug 3 (${label}): the transport stays under the pointer between Live and history`, async ({ page }) => {
            await routeRerun(page, { rerunDone: true });
            const main = await openWorkflow(page, 3);
            const bar = main.getByRole("group", { name: "Timeline" });
            const slider = bar.getByRole("slider", { name: "Timeline position" });
            await expect(bar).toHaveAttribute("data-mode", "live");
            // A button's layout box is its wrapper's: the theme lifts a hovered button by a pixel.
            const boxes = () => bar.evaluate(el => Object.fromEntries([["bar", el], ["slider", el.querySelector('input[type="range"]')],
                ...["replay-back", "replay-play", "replay-on"].map(action => [action, el.querySelector(`[data-action="${action}"]`).closest(".ps-workflow-tool-wrap")])]
                .map(([key, node]) => { const r = node.getBoundingClientRect(); return [key, [r.x, r.y, r.width, r.height].map(v => Math.round(v * 10) / 10)]; })));
            const live = await boxes();
            await shot(page, `bug3-${label.replace(/ /g, "-")}-live`);
            const value = async () => Number(await slider.inputValue());
            const press = async (action, earlier) => {
                const box = await bar.locator(`[data-action="${action}"]`).boundingBox();
                const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
                for (let i = 0; i < 3; i++) {
                    const before = await value();
                    if (touch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
                    await expect.poll(value, { timeout: 2000 }).not.toBe(before);
                    if (earlier && i === 0) await shot(page, `bug3-${label.replace(/ /g, "-")}-history`);
                    expect(earlier ? await value() < before : await value() > before, `${action} ${i + 1}`).toBe(true);
                    expect(await page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.closest("button")?.dataset.action ?? null, [x, y]),
                        `${action} ${i + 1}`).toBe(action);
                    expect(await boxes(), `${action} ${i + 1}`).toEqual(live);
                }
            };
            await press("replay-back", true);
            await expect(bar).toHaveAttribute("data-mode", "history");
            await press("replay-on", false);
            await expect(bar).toHaveAttribute("data-mode", "live");
        });
    });
}

// Owner bug 6 (build 4.2, after-bug3-640-history.png): at 640 px the run picker "#3 ▾" covered the state chip ("#3 ▾ompleted").
// The picker and the chip keep their widths side by side; the meta (the origin first) gives way.
test("bug 6: at 640 px with a long re-run origin the run picker never covers the state chip", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 800 });
    const errors = watchErrors(page);
    const origin = "reconcile_the_provisioned_cluster_inventory_with_the_capacity_plan_and_notify".slice(0, 64);
    await routeRerun(page, { rerunDone: true, rerunOrigin: { mode: "run_again", stateId: origin } });
    const main = await openWorkflow(page, 3);
    const status = main.locator('.ps-wf-bar.is-run [data-wf-chrome="status"]');
    const chip = status.locator(".ps-wf-state");
    await expect(chip).toHaveText("Completed");
    await expect(status.locator('[data-wf-chrome="meta"]')).toContainText(origin.slice(0, 3));
    const geometry = await status.evaluate((group) => {
        const box = (element) => element.getBoundingClientRect().toJSON();
        const chipEl = group.querySelector(".ps-wf-state");
        // The picker's own parts (its label, face and select), not only its group's box, which may be narrower than they are.
        const pickers = [...group.querySelectorAll(".ps-wf-picker-label, .ps-wf-picker-face, .ps-wf-picker-native")].map(box);
        const chipBox = box(chipEl);
        const onTop = [0.1, 0.5, 0.9].every((at) => chipEl.contains(document.elementFromPoint(chipBox.left + chipBox.width * at, chipBox.top + chipBox.height / 2)));
        return { pickers, chip: chipBox, whole: chipEl.scrollWidth <= chipEl.clientWidth + 1, onTop };
    });
    const words = JSON.stringify(geometry);
    expect(geometry.pickers.length, words).toBeGreaterThanOrEqual(2);
    const intersect = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    expect(geometry.pickers.some((part) => intersect(part, geometry.chip)), `the picker and the chip do not intersect ${words}`).toBe(false);
    expect(geometry.whole, `the chip shows all its words ${words}`).toBe(true);
    expect(geometry.onTop, `nothing covers the chip ${words}`).toBe(true);
    await shot(page, "bug6-run-header-640");
    expect(errors).toEqual([]);
});

test("the header caret opens the right plan for a failure or a selected node", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    const main = await openWorkflow(page, 2);
    const caret = main.getByRole("button", { name: "Re-run options", exact: true });
    const sheet = sheetOf(page);
    const menu = main.getByRole("menu", { name: "Re-run options", exact: true });
    await main.locator('[data-action="run-again-dialog"]').click();
    const start = page.getByRole("dialog", { name: "Run provision-cluster again", exact: true });
    await expect(start).toBeVisible();
    await expect(menu).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(start).toBeHidden();
    await caret.focus();
    await caret.press("ArrowDown");
    const failure = menu.getByRole("menuitem", { name: "Re-run from the failure…", exact: true });
    await expect(failure).toBeFocused();
    await failure.press("Escape");
    await expect(menu).toBeHidden();
    await expect(caret).toBeFocused();
    await caret.press("Enter");
    await failure.press("Enter");
    await expect.poll(() => state.plans.at(-1)?.query).toEqual({});
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(caret).toBeFocused();

    await inspect(main, "provision", false);
    await caret.click();
    await menu.getByRole("menuitem", { name: "Re-run from provision · visit 1…", exact: true }).click();
    await expect.poll(() => state.plans.at(-1)?.query).toEqual({ executionId: "nx-provision-1" });
    expect(errors).toEqual([]);
});

test("on a phone the header caret opens the timeline visit in the re-run sheet", async ({ page }) => {
    await page.setViewportSize(PHONE);
    const errors = watchErrors(page);
    const state = await routeRerun(page);
    const main = await openWorkflow(page, 2);
    const timeline = main.getByRole("group", { name: "Timeline" });
    await timeline.locator('[data-action="replay-back"]').click();
    await expect(timeline).toHaveAttribute("data-mode", "history");
    const caret = main.getByRole("button", { name: "Re-run options", exact: true });
    expect((await caret.boundingBox()).width).toBeGreaterThanOrEqual(44);
    await caret.click();
    const item = main.getByRole("menuitem", { name: "Re-run from plan · visit 1…", exact: true });
    const box = await item.boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    await item.click();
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
        const cancel = sheet.getByRole("button", { name: "Cancel", exact: true });
        const fontPixels = control => control.evaluate(element => parseFloat(getComputedStyle(element).fontSize));
        const sharedControlPixels = await cancel.evaluate(element => {
            const probe = document.createElement("span");
            probe.style.fontSize = "var(--ps-control-font-size, 0.92rem)";
            element.append(probe);
            const pixels = parseFloat(getComputedStyle(probe).fontSize);
            probe.remove();
            return pixels;
        });
        expect(await fontPixels(cancel)).toBeGreaterThanOrEqual(sharedControlPixels);
        await expect.poll(() => state.plans.at(-1).query).toEqual({ executionId: "nx-provision-1", mode: "supply", revision: 3 });
        const supply = sheet.locator('[data-field="rerun-supply"]');
        await expect(supply).toBeVisible();
        const start = sheet.locator('[data-action="rerun-start"]');
        await expect(start).toHaveText("Start #3");
        await expect(start).toBeDisabled();
        await expect(start).toHaveAttribute("title", "Choose an outcome.");
        const outcome = supply.locator('[data-field="rerun-outcome"]');
        expect(await fontPixels(outcome)).toBeGreaterThanOrEqual(phone ? 16 : 12.5);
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
        await expect(main.locator('[data-field="rerun-of"]')).toHaveText(phone ? "re-run" : "re-run · supplied provision");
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
        if (phone) {
            await graph.getByRole("button", { name: "Nodes list" }).click();
            const row = id => graph.locator(`.ps-workflow-outline-row[data-node-id="${id}"]`);
            for (const id of ["validate", "plan"]) {
                await expect(row(id)).toHaveAttribute("data-reused", "true");
                await expect(row(id)).not.toHaveAttribute("data-supplied", /.*/);
                await expect(row(id)).toContainText("Reused from #2");
            }
            await expect(row("provision")).toHaveAttribute("data-supplied", "true");
            await expect(row("provision")).toHaveAttribute("data-mark", "supplied");
            await expect(row("provision")).not.toHaveAttribute("data-reused", /.*/);
            await graph.getByRole("button", { name: "Graph view" }).click();
        }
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

        // The Node panel: the supplied visit did not run, who gave it, and why; Open in #2. UX C2 (ruling 5): "did not run"
        // is the Visits line (no duration), the reason is said once, in the verdict line, and the person is named.
        const panel = await inspect(main, "provision", phone);
        const origin = panel.locator('[data-field="visit-provenance"][data-provenance="supplied"]');
        await expect(origin.locator(".ps-wf-provenance-head")).toHaveText(/^✎ Supplied in #3 · by a person · Affan Dar · \d{2}:\d{2}:\d{2} [A-Z][A-Za-z0-9+:-]*$/);
        await expect(origin.locator('[data-field="supplied-reason"]')).toHaveCount(0);
        await expect(panel.locator('[data-fact="now"]')).toHaveText(`Supplied · provisioned · ${WHY}`);
        await expect(panel.locator('[data-fact="runs"] strong')).toHaveText("1 · did not run");
        await expect(panel.getByText(WHY, { exact: false })).toHaveCount(1);
        await expect(origin.locator('[data-action="open-rerun-origin"]')).toHaveText("Open in #2");
        await shot(page, `rerun-three-node-${viewport.width}`);
        if (phone) await main.getByRole("button", { name: "← Graph", exact: true }).click();

        // The Log: the reused lines folded into one, the supplied line its own and in view.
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

// Fix 2, rulings 8 and 9; UX C2 ruling 21: the run header across UTC midnight in a browser in Los Angeles reads the local
// time and zone (18:30 PST the day before; owner decision local-time-20261104). A desktop's face is one status group on one
// line, apart from the controls, even in a narrow pane; a phone's is compact ("#3", "Completed · 2:00:35") and its full words
// (the start with its local date and zone, the rev, where it re-ran from) are the state's tooltip and the picker's face and
// option tooltips.
test.describe("fix 2, rulings 8 and 9: the run header in Los Angeles", () => {
    test.use({ timezoneId: "America/Los_Angeles" });
    const STARTED = "2026-11-29T02:30:05.000Z";
    const ENDED = "2026-11-29T04:30:40.000Z";
    const FULL = "started 2026-11-28 18:30:05 PST";
    const midnight = async (page, options = {}) => {
        await routeRerun(page, { rerunDone: true, ...options });
        await page.route(`**/api/v1/**/sessions/${W3}/events**`, (route) => route.fulfill({ json: { ok: true, result: [
            { sessionId: W3, seq: 1, eventType: "workflow.started", createdAt: STARTED, data: { runId: `run-${W3}`, mode: "live", revision: 3,
                definitionHash: `h-${W3}`, irSha256: "ir", name: "provision-cluster", version: "1.2.0", initial: "validate", states: STATES } },
            { sessionId: W3, seq: 2, eventType: "workflow.completed", createdAt: ENDED, data: { runId: `run-${W3}`, name: "provision-cluster",
                stateId: "done", outcome: "succeeded" } },
        ] } }));
    };
    const oneLine = (locator) => locator.evaluate((element) => {
        const line = parseFloat(getComputedStyle(element).lineHeight) || parseFloat(getComputedStyle(element).fontSize) * 1.4;
        return { height: element.getBoundingClientRect().height, line, wraps: element.scrollWidth > element.clientWidth + 1 };
    });

    for (const width of [1280, 720]) {
        test(`desktop at ${width} px: one status group, its text and tooltips in the local zone, the controls apart`, async ({ page }) => {
            await page.setViewportSize({ width, height: 800 });
            const errors = watchErrors(page);
            await midnight(page);
            const main = await openWorkflow(page, 3);
            const bar = main.locator(".ps-wf-bar.is-run");
            const status = bar.locator('[data-wf-chrome="status"]');
            await expect(status.locator(".ps-wf-picker.is-number .ps-wf-picker-face")).toHaveText("#3");
            await expect(status.locator(".ps-wf-state")).toHaveText("Completed");
            await expect(status.locator('[data-wf-chrome="meta"]')).toHaveText("rev 3 · re-run · supplied provision · 18:30 PST · 2:00:35");
            await expect(status.locator('[data-wf-chrome="meta"]')).toHaveAttribute("title", `rev 3 · ${FULL} · ran 2:00:35`);
            const select = status.getByRole("combobox", { name: "Workflow", exact: true });
            await expect(select).toHaveAttribute("title", `#3 · Completed · rev 3 · re-run · supplied provision · ${FULL} · ran 2:00:35`);
            await expect(select.locator(`option[value="${W3}"]`)).toHaveAttribute("title", `#3 · Completed · rev 3 · re-run · supplied provision · ${FULL} · ran 2:00:35`);
            await expect(select.locator(`option[value="${W3}"]`)).toHaveText(/^#3 · 1\.2\.0 · Completed · 18:30 PST$/);
            // One line: the group's parts share a row, nothing in it wraps, and it stays clear of the controls.
            const box = await status.boundingBox();
            const parts = [status.locator(".ps-wf-picker.is-number"), status.locator(".ps-wf-state"), status.locator('[data-wf-chrome="meta"]')];
            for (const part of parts) {
                const partBox = await part.boundingBox();
                expect(Math.abs(partBox.y + partBox.height / 2 - (box.y + box.height / 2)), "one row").toBeLessThan(4);
            }
            const meta = await oneLine(status.locator('[data-wf-chrome="meta"]'));
            expect(meta.height, `the meta is one line ${JSON.stringify(meta)}`).toBeLessThan(meta.line * 1.6);
            expect(box.height).toBeLessThan(52);
            const barBox = await bar.boundingBox();
            expect(box.x + box.width).toBeLessThanOrEqual(barBox.x + barBox.width + 0.5);
            const controls = await bar.locator('[data-wf-chrome="controls"]').boundingBox();
            const apart = box.x + box.width <= controls.x + 0.5 || box.y + box.height <= controls.y + 0.5;
            expect(apart, "the controls are beside or below the group, never over it").toBe(true);
            await shot(page, `fix2-r9-header-${width}`);
            expect(errors).toEqual([]);
        });
    }

    // Fix 3 (ruling 5): " · " between the state and its meta; in a narrow desktop pane a long ordinary re-run origin gives
    // way with an ellipsis while the start and the elapsed time stay whole, on one line.
    // UX C2 (ruling 17): a legal state id (64 characters at most, compiler.ts), and a pane narrow enough to force the ellipsis.
    test("narrow desktop at 640 px: a long re-run origin ends in an ellipsis; the start and elapsed time stay in view", async ({ page }) => {
        await page.setViewportSize({ width: 640, height: 800 });
        const errors = watchErrors(page);
        const origin = "reconcile_the_provisioned_cluster_inventory_with_the_capacity_plan_and_notify".slice(0, 64);
        expect(origin).toHaveLength(64);
        await midnight(page, { rerunOrigin: { mode: "run_again", stateId: origin } });
        const main = await openWorkflow(page, 3);
        const status = main.locator('.ps-wf-bar.is-run [data-wf-chrome="status"]');
        const meta = status.locator('[data-wf-chrome="meta"]');
        await expect(meta).toHaveText(`rev 3 · re-run from ${origin} · 18:30 PST · 2:00:35`);
        await expect(status.locator(".ps-wf-bar-sep")).toHaveText("·");
        const geometry = await status.evaluate((group) => {
            const box = (element) => element.getBoundingClientRect();
            const chip = box(group.querySelector(".ps-wf-state"));
            const sep = group.querySelector(".ps-wf-bar-sep");
            const metaEl = group.querySelector('[data-wf-chrome="meta"]');
            const link = metaEl.querySelector('[data-field="rerun-of"]');
            const text = (pattern) => {
                // UX C2 (ruling 2): the start and the elapsed time are each their own part (a span), no longer bare text.
                const node = [...metaEl.childNodes].find(item => pattern.test(item.textContent));
                const range = document.createRange();
                range.selectNodeContents(node);
                const rect = range.getBoundingClientRect();
                return { left: rect.left, right: rect.right, width: rect.width, mid: rect.top + rect.height / 2 };
            };
            const line = parseFloat(getComputedStyle(metaEl).lineHeight) || parseFloat(getComputedStyle(metaEl).fontSize) * 1.4;
            const pane = box(group.closest(".ps-wf-tab"));
            return {
                groupRight: box(group).right, groupLeft: box(group).left, paneRight: pane.right, paneLeft: pane.left,
                chipRight: chip.right, sepLeft: sep ? box(sep).left : null, sepRight: sep ? box(sep).right : null, metaLeft: box(metaEl).left,
                metaRight: box(metaEl).right, metaHeight: box(metaEl).height, line,
                ellipsis: getComputedStyle(link).textOverflow, cut: link.scrollWidth > link.clientWidth + 1,
                start: text(/18:30 PST/), took: text(/2:00:35/), linkMid: box(link).top + box(link).height / 2,
            };
        });
        expect(geometry.sepLeft, "a separator between the state and its meta").not.toBeNull();
        expect(geometry.sepLeft).toBeGreaterThanOrEqual(geometry.chipRight);
        expect(geometry.sepRight).toBeLessThanOrEqual(geometry.metaLeft);
        expect(geometry.ellipsis).toBe("ellipsis");
        expect(geometry.cut, "the origin gives way").toBe(true);
        for (const part of [geometry.start, geometry.took]) {
            expect(part.width, JSON.stringify(geometry)).toBeGreaterThan(0);
            expect(part.right, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.metaRight + 0.5);
            // Inside the visible status group and the pane, not only inside the meta box.
            expect(part.right, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.groupRight + 0.5);
            expect(part.right, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.paneRight + 0.5);
            expect(part.left, JSON.stringify(geometry)).toBeGreaterThanOrEqual(geometry.paneLeft - 0.5);
            expect(Math.abs(part.mid - geometry.linkMid), "one line").toBeLessThan(4);
        }
        expect(geometry.metaHeight, JSON.stringify(geometry)).toBeLessThan(geometry.line * 1.6);
        await shot(page, "fix3-r5-header-720-long-origin");
        expect(errors).toEqual([]);
    });

    test.describe("a phone (390 x 844, touch)", () => {
        test.use({ hasTouch: true, isMobile: true });
        test("phone at 390 px: the compact face, its words in the tooltips and options", async ({ page }) => {
            await page.setViewportSize(PHONE);
            const errors = watchErrors(page);
            await midnight(page);
            const main = await openWorkflow(page, 3);
            const face = main.locator(".ps-wf-tab-head .ps-wf-picker.is-number");
            await expect(face.locator(".ps-wf-picker-face")).toHaveText("#3");
            const chip = main.locator(".ps-wf-bar.is-run .ps-wf-state");
            await expect(chip).toHaveText("Completed · 2:00:35");
            await expect(chip).toHaveAttribute("title", /Started 2026-11-28 18:30:05 PST · rev 3 · re-run · supplied provision$/);
            await expect(main.locator('.ps-wf-bar.is-run [data-wf-chrome="meta"]')).toHaveText("re-run");
            const select = main.getByRole("combobox", { name: "Workflow", exact: true });
            await expect(select).toHaveAttribute("title", `#3 · Completed · rev 3 · re-run · supplied provision · ${FULL} · ran 2:00:35`);
            const option = select.locator(`option[value="${W3}"]`);
            await expect(option).toHaveText("#3 · 1.2.0 · Completed · 18:30 PST · rev 3 · re-run · supplied provision");
            await expect(option).toHaveAttribute("title", `#3 · Completed · rev 3 · re-run · supplied provision · ${FULL} · ran 2:00:35`);
            const chipSize = await oneLine(chip);
            expect(chipSize.wraps, "the chip is not cut").toBe(false);
            const faceBox = await face.boundingBox();
            expect(faceBox.x + faceBox.width).toBeLessThanOrEqual(390 + 0.5);
            await shot(page, "fix2-r9-header-390");
            expect(errors).toEqual([]);
        });
    });
});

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
        const graph = main.getByRole("group", { name: "Workflow graph" });
        const reused = graph.locator('.ps-workflow-node[data-reused="true"] .ps-workflow-node-meta.is-state').first();
        for (let i = 0; i < 8 && !await reused.isVisible(); i++) {
            await graph.getByRole("button", { name: "Zoom in", exact: true }).click();
        }
        await expect(reused).toBeVisible();
        await page.mouse.move(2, 400);
        const measured = await contrasts(page, [
            '.ps-workflow-node[data-reused="true"] .ps-workflow-node-meta.is-state',
            '.ps-workflow-node[data-supplied="true"] .ps-workflow-node-meta.is-state',
            // Review 2026-11-28 (UX-A6): the re-run origin is a link in the meta line, not a chip.
            ".ps-wf-rerun-of.is-supplied",
            ".ps-wf-provenance.is-supplied .ps-wf-provenance-head",
            // UX C2 (ruling 5): the reason is in the verdict line now, not a Reason row.
            '.ps-wf-node [data-fact="now"]',
        ]);
        for (const selector of ['[data-reused="true"]', '[data-supplied="true"]', ".ps-wf-rerun-of", ".ps-wf-provenance-head", '[data-fact="now"]']) {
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

// UX C2 (Impeccable re-review of build 4): the Node panel, the failure banner, the run header and the re-run sheet.
test.describe("UX C2", () => {
    const style = (locator) => locator.evaluate((element) => {
        const css = getComputedStyle(element);
        const probe = document.createElement("span");
        probe.style.color = "var(--ps-foreground)";
        element.closest(".ps-wf-tab").appendChild(probe);
        const foreground = getComputedStyle(probe).color;
        probe.remove();
        return { color: css.color, weight: Number(css.fontWeight), size: parseFloat(css.fontSize), foreground };
    });

    test("ruling 1: the verdict line is the strongest text after the title; the visit header is plain, muted and smaller", async ({ page }) => {
        await page.setViewportSize(DESKTOP);
        const errors = watchErrors(page);
        await routeRerun(page);
        const main = await openWorkflow(page, 2);
        const panel = await inspect(main, "plan", false);
        const verdict = await style(panel.locator('[data-fact="now"]'));
        const head = await style(panel.locator('[data-field="visit-head"]'));
        expect(verdict.color, "the verdict is the foreground colour, not muted").toBe(verdict.foreground);
        expect(verdict.weight).toBeGreaterThanOrEqual(600);
        expect(head.color, "the visit header is muted").not.toBe(head.foreground);
        expect(head.weight).toBeLessThan(verdict.weight);
        expect(head.size).toBeLessThan(verdict.size);
        expect(head.size).toBeGreaterThanOrEqual(11);
        expect(errors).toEqual([]);
    });

    test("fix 1 F: the start keeps its whole width until the re-run origin is at its minimum, and only then gives way", async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const errors = watchErrors(page);
        await routeRerun(page, { rerunDone: true });
        const main = await openWorkflow(page, 3);
        const status = main.locator('.ps-wf-bar.is-run [data-wf-chrome="status"]');
        const squeeze = (where) => status.evaluate((group, where) => {
            const meta = group.querySelector('[data-wf-chrome="meta"]');
            const origin = meta.querySelector('[data-field="rerun-of"]');
            const start = meta.querySelector('[data-part="started"]');
            // The whole widths, nothing given way: each part at its own width, the meta free of its pane.
            meta.style.maxWidth = "none";
            meta.style.flex = "none";
            meta.style.width = "max-content";
            const whole = { meta: meta.getBoundingClientRect().width, origin: origin.getBoundingClientRect().width, start: start.getBoundingClientRect().width };
            const min = parseFloat(getComputedStyle(origin).minWidth);
            const room = whole.origin - min;
            // `where`: the share of the origin's room taken away (below 1: before its minimum; above 1: past it).
            meta.style.width = `${whole.meta - room * where}px`;
            return { room, min, whole, meta: meta.getBoundingClientRect().width, origin: origin.getBoundingClientRect().width, start: start.getBoundingClientRect().width };
        }, where);
        const before = await squeeze(0.8);
        expect(before.room, JSON.stringify(before)).toBeGreaterThan(20);
        expect(before.origin, JSON.stringify(before)).toBeGreaterThan(before.min + 1);
        expect(before.start, `before the origin's minimum the start keeps its whole width ${JSON.stringify(before)}`).toBe(before.whole.start);
        const past = await squeeze(1.5);
        expect(Math.abs(past.origin - past.min), `past it the origin is at its minimum ${JSON.stringify(past)}`).toBeLessThanOrEqual(0.5);
        expect(past.start, `and only then the start gives way ${JSON.stringify(past)}`).toBeLessThan(past.whole.start - 1);
        expect(errors).toEqual([]);
    });

    // The review's case (#4: no re-run words, the meta 5 px wider than its pane: 180 px in 175 px), then a re-run whose origin is long.
    for (const [number, short, rerunDone] of [[2, 5, false], [3, 60, true]]) test(`ruling 2: in the default three-pane layout Run again never covers the state or the elapsed time (#${number})`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const errors = watchErrors(page);
        await routeRerun(page, { rerunDone });
        const squeeze = async (status, short) => status.evaluate((group, by) => {
            const meta = group.querySelector('[data-wf-chrome="meta"]');
            meta.style.maxWidth = `${meta.scrollWidth - by}px`;
            const box = (element) => element.getBoundingClientRect();
            const rectOf = (pattern) => {
                const node = [...meta.childNodes].find((item) => pattern.test(item.textContent.trim()));
                if (!node) return null;
                const range = document.createRange();
                range.selectNodeContents(node);
                return { rect: range.getBoundingClientRect(), cut: node.nodeType === 1 && node.scrollWidth > node.clientWidth + 1 };
            };
            const controls = group.closest(".ps-wf-bar").querySelector('[data-wf-chrome="controls"]');
            return { meta: box(meta), took: rectOf(/^(run )?\d+:\d{2}$/), started: rectOf(/^\d{2}:\d{2} [A-Z][A-Za-z0-9+:-]*$/), origin: rectOf(/^re-run/), reruns: rectOf(/^Re-run as/),
                chip: box(group.querySelector(".ps-wf-state")), controls: box(controls) };
        }, short);
        const apart = (a, b) => a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;
        {
            const main = await openWorkflow(page, number);
            const status = main.locator('.ps-wf-bar.is-run [data-wf-chrome="status"]');
            const shown = await squeeze(status, short);
            const words = JSON.stringify(shown);
            expect(shown.took, words).not.toBeNull();
            expect(shown.took.cut, words).toBe(false);
            expect(shown.took.rect.right, `#${number}: the elapsed time is whole ${words}`).toBeLessThanOrEqual(shown.meta.right + 0.5);
            expect(apart(shown.chip, shown.controls), "the state is clear of the controls").toBe(true);
            expect(apart(shown.took.rect, shown.controls), "the elapsed time is clear of the controls").toBe(true);
            // What gave way: the re-run words first (#3's origin, #2's "Re-run as #3"), never the elapsed time.
            if (number === 3) expect(shown.origin.cut, `the re-run origin is cut first ${words}`).toBe(true);
            else expect(shown.started.cut, `the start time gives way ${words}`).toBe(true);
        }
        expect(errors).toEqual([]);
    });

    test("ruling 5 (N7): the sheet says 'does not run' once; its radio rows are at least 24 px and the whole row is the target", async ({ page }) => {
        await page.setViewportSize(DESKTOP);
        const errors = watchErrors(page);
        await routeRerun(page);
        const main = await openWorkflow(page, 2);
        await main.locator('[data-action="rerun-from-failure"]').click();
        const sheet = sheetOf(page);
        await sheet.getByRole("radio", { name: "Supply this step's result and go on", exact: true }).check();
        await sheet.locator('[data-field="rerun-outcome"]').selectOption("provisioned");
        await expect(sheet.locator('[data-field="rerun-effect"]')).toContainText("does not run");
        expect(((await sheet.innerText()).match(/does not run/g) ?? []).length).toBe(1);
        for (const row of await sheet.locator(".ps-wf-choice").all()) {
            expect((await row.boundingBox()).height).toBeGreaterThanOrEqual(24 - 0.01);
        }
        const run = sheet.locator(".ps-wf-choice", { has: page.getByRole("radio", { name: "Run this step again", exact: true }) });
        const box = await run.boundingBox();
        await page.mouse.click(box.x + box.width - 4, box.y + box.height / 2);
        await expect(sheet.getByRole("radio", { name: "Run this step again", exact: true })).toBeChecked();
        expect(errors.filter((item) => !item.includes("422"))).toEqual([]);
    });

    test.describe("a phone (390 x 844, touch)", () => {
        test.use({ hasTouch: true, isMobile: true });
        test("ruling 18: the phone's failure sentence has its own row, whole or 2 lines, with Details and Re-run on the next", async ({ page }) => {
            await page.setViewportSize(PHONE);
            const errors = watchErrors(page);
            await routeRerun(page);
            const main = await openWorkflow(page, 2);
            const banner = main.locator(".ps-wf-failure");
            const line = banner.locator(":scope > .ps-wf-line.is-error");
            const toggle = line.getByRole("button");
            await expect(toggle).toHaveText("provision failed: provision timed out after 300 s.");
            const shown = await banner.evaluate((element) => {
                const box = (item) => item.getBoundingClientRect();
                const lineEl = element.querySelector(":scope > .ps-wf-line.is-error");
                const toggleEl = lineEl.querySelector("button");
                const style = getComputedStyle(toggleEl);
                return { banner: box(element), line: box(lineEl), toggle: box(toggleEl), lineHeight: parseFloat(style.lineHeight),
                    clippedX: toggleEl.scrollWidth > toggleEl.clientWidth + 1, clippedY: toggleEl.scrollHeight > toggleEl.clientHeight + 1,
                    details: box(element.querySelector(":scope > .ps-wf-failure-details > summary")),
                    rerun: box(element.querySelector('[data-action="rerun-from-failure"]')) };
            });
            const words = JSON.stringify(shown);
            expect(shown.line.width, `the sentence has the row ${words}`).toBeGreaterThanOrEqual(shown.banner.width - 1);
            expect(shown.clippedX || shown.clippedY, `not clipped ${words}`).toBe(false);
            expect(shown.toggle.height, "two lines at most").toBeLessThanOrEqual(2 * shown.lineHeight + 24 + 1);
            for (const action of [shown.details, shown.rerun]) expect(action.top, `actions on the next row ${words}`).toBeGreaterThanOrEqual(shown.line.bottom - 1);
            expect(errors).toEqual([]);
        });

        // Owner bug 5 (build 4.2): the toggle computed display: flow-root, so its 2-line clamp did nothing and an 84-character
        // sentence took 3 lines.
        test("bug 5: an 84-character failure sentence is 2 lines on a phone, and all of it after a tap", async ({ page }) => {
            await page.setViewportSize(PHONE);
            const errors = watchErrors(page);
            const SENTENCE = "provision failed: Health probe failed because payment-gateway returned HTTP 503 now.";
            expect(SENTENCE).toHaveLength(84);
            await routeRerun(page, { failureMessage: SENTENCE.slice("provision failed: ".length) });
            const main = await openWorkflow(page, 2);
            const toggle = main.locator(".ps-wf-failure > .ps-wf-line.is-error").getByRole("button");
            await expect(toggle).toHaveText(SENTENCE);
            const words = () => toggle.evaluate((element) => {
                const text = element.firstElementChild ?? element;
                const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
                return { lines: Math.round(text.getBoundingClientRect().height / lineHeight), clipped: text.scrollHeight > text.clientHeight + 1 };
            });
            expect(await words()).toEqual({ lines: 2, clipped: true });
            await shot(page, "bug5-failure-clamped-390");
            await toggle.tap();
            await expect(toggle).toHaveAttribute("aria-expanded", "true");
            expect(await words()).toEqual({ lines: 3, clipped: false });
            await expect(toggle).toHaveText(SENTENCE);
            await shot(page, "bug5-failure-open-390");
            expect(errors).toEqual([]);
        });

        test("ruling 7 (N10): the phone's 'Re-run as #3' is a link, as on a desktop", async ({ page }) => {
            await page.setViewportSize(PHONE);
            const errors = watchErrors(page);
            await routeRerun(page, { rerunDone: true });
            const main = await openWorkflow(page, 2);
            const reruns = main.locator('[data-field="reruns"]').filter({ visible: true });
            await expect(reruns).toHaveText("Re-run as #3");
            const link = reruns.getByRole("button", { name: "#3", exact: true });
            await link.click();
            await expect(main.locator(`.ps-wf-body[data-session-id="${W3}"]`)).toBeVisible();
            expect(errors).toEqual([]);
        });
    });
});
