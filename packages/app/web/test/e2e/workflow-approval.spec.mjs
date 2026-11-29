// A pending Workflow approval in the mounted Portal (review R1, R5): the question, the due line, a labelled optional
// Reason, then Approve and Reject, which stay in view while the Node panel or the phone Node sheet scrolls. The Web API
// is a fixture over the shared stub server; no model provider or live Azure service is used.
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

// UX C2 (ruling 21; owner decision local-time-20261104): times read in the reader's zone; this spec pins Los Angeles.
test.use({ timezoneId: "America/Los_Angeles" });

const OWNER_ID = "11111110-2222-3333-4444-555555555551";
const WORKFLOW_ID = "77777777-2222-3333-4444-555555555556";
const CHAT_MODEL = "shared-chat:gpt-chat";
const QUESTION = ["Ship release 4.2 to every region?", ...Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: the change in region ${i + 1} is ready.`)].join("\n");
const STATES = [
    { id: "consent", type: "approval", question: "Ship release 4.2?", timeoutSeconds: 172800,
        outcomes: ["approved", "rejected"], next: { approved: "done", rejected: "done", timed_out: "done" } },
    { id: "done", type: "terminal", outcome: "succeeded" },
];
const APPROVAL = { approvalId: "nx-consent-1", runId: "run-approval-1", question: QUESTION, context: { change: "release 4.2", regions: 40 },
    contextSha256: "a".repeat(64), deadlineAt: "2026-11-29T05:37:25Z", status: "pending", decision: null };

function model({ mayAnswer = true } = {}) {
    return {
        workflowId: WORKFLOW_ID,
        definition: { state: "published", semver: "1.0.0", currentRevision: 1, publishedRevision: 1, publishedDefinitionHash: "hash-approval" },
        revision: { revision: 1, definitionHash: "hash-approval", valid: true, irSha256: "ir-approval", name: "approval-demo", diagnostics: [] },
        graph: { revision: 1, initial: "consent", states: STATES },
        runs: [{ runId: "run-approval-1", mode: "live", status: "running", revision: 1 }],
        run: {
            runId: "run-approval-1", mode: "live", status: "running", output: null, error: null, kvRevision: 1, kv: "{}", inbox: [], outbox: [],
            nodeExecutions: [{ nodeExecutionId: "nx-consent-1", stateId: "consent", ordinal: 1, state: "pending", kvRevision: 1,
                approval: { ...APPROVAL, mayAnswer, answerReason: mayAnswer ? null : "Only the Workflow owner can answer this approval." } }],
        },
        personCommands: { operations: mayAnswer ? ["approval_respond"] : [], viewer: { allowed: true } },
    };
}

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1, admin: true }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

const answer = (route, result) => route.fulfill({ json: { ok: true, result } });
const workflowTab = (page) => page.locator(".ps-wf-tab").filter({ visible: true }).first();

async function openApproval(page, readModel, { phone = false } = {}) {
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    const commands = [];
    const owner = { sessionId: OWNER_ID, title: "Release", status: "idle", model: CHAT_MODEL, createdAt: 1_785_000_000_000, updatedAt: 1_785_000_000_000 };
    const workflow = { sessionId: WORKFLOW_ID, title: "Workflow: approval-demo", sessionKind: "workflow", parentSessionId: OWNER_ID,
        status: "running", model: null, createdAt: 1_785_000_001_000, updatedAt: 1_785_000_001_000 };
    const sessions = [owner, workflow];
    await page.routeWebSocket("**/api/v1/ws", () => {});
    await page.route("**/api/v1/**", async (route) => {
        const req = route.request();
        const pathname = new URL(req.url()).pathname;
        if (pathname.endsWith("/bootstrap")) {
            return route.fulfill({ json: { ok: true, mode: "remote", workerCount: 1, defaultModel: CHAT_MODEL, modelsByProvider: [],
                logConfig: { available: false, availabilityReason: "approval E2E fixture" },
                auth: { principal: { provider: "dev", subject: "viewer", email: "viewer@example.invalid", displayName: "Viewer", groups: [], roles: ["user"] },
                    authorization: { allowed: true, role: "user", reason: "fixture", matchedGroups: [] } },
                workflows: { schema: 1, enabled: true } } });
        }
        if (pathname.endsWith("/models")) return answer(route, [{ providerId: "shared-chat", modelName: "gpt-chat", qualifiedName: CHAT_MODEL }]);
        if (pathname.endsWith("/providers") || pathname.endsWith("/providers/status")) return answer(route, { providers: [] });
        if (pathname.endsWith("/defaults")) return answer(route, {});
        if (pathname.endsWith("/management/sessions")) return answer(route, { sessions, hasMore: false, nextCursor: null });
        if (pathname.endsWith("/sessions") && req.method() === "GET") return answer(route, { sessions, hasMore: false });
        if (pathname.endsWith(`/sessions/${WORKFLOW_ID}/workflow/commands`) && req.method() === "POST") {
            const body = req.postDataJSON();
            commands.push(body);
            // The SDK's approval receipt (approval.ts), with its masked actor; the read is not refreshed yet.
            const command = body.command ?? {};
            return answer(route, { workflowSessionId: WORKFLOW_ID, runId: command.run_id, approvalId: command.approval_id,
                operation: "approval_respond", decision: command.decision, reason: command.reason ?? null,
                decidedAt: "2026-11-28T19:33:23.000Z", decidedBy: { by: "a person", name: "Viewer" },
                contextSha256: command.context_sha256 ?? null, viaSessionId: null, replayed: false });
        }
        if (pathname.endsWith(`/sessions/${WORKFLOW_ID}/workflow`) && req.method() === "GET") return answer(route, readModel);
        if (pathname.endsWith("/events")) return answer(route, []);
        const session = pathname.endsWith(`/sessions/${WORKFLOW_ID}`) ? workflow : pathname.endsWith(`/sessions/${OWNER_ID}`) ? owner : null;
        if (session) return answer(route, { ...session, events: [], messages: [], pendingMessages: [] });
        return route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${WORKFLOW_ID}`);
    const tab = workflowTab(page);
    const node = tab.getByRole("button", { name: "Inspect consent", exact: true });
    await expect(node).toBeVisible();
    await node.click();
    const details = tab.getByRole("region", { name: "Node details", exact: true });
    if (phone && !(await details.isVisible())) await node.click();
    await expect(details).toBeVisible();
    return { tab, details, commands };
}

const inView = async (target, scroller) => {
    const [box, frame] = await Promise.all([target.boundingBox(), scroller.boundingBox()]);
    return box !== null && box.y >= frame.y - 1 && box.y + box.height <= frame.y + frame.height + 1;
};

for (const phone of [false, true]) {
    test(`${phone ? "phone" : "desktop"}: the approval reads question, due, Reason, then Approve and Reject, which stay in view while it scrolls`, async ({ page }) => {
        const { tab, details, commands } = await openApproval(page, model(), { phone });
        const question = details.locator("[data-field=approval-question]");
        const due = details.locator("[data-field=approval-due]");
        const reason = details.getByRole("textbox", { name: "Reason (optional)" });
        const bar = details.getByRole("group", { name: "Answer" });
        const approve = bar.getByRole("button", { name: "Approve", exact: true });
        const reject = bar.getByRole("button", { name: "Reject", exact: true });
        await expect(due).toHaveText("Waiting for you · due 21:37 PST · You or the session can answer");
        await expect(due).toHaveAttribute("title", "2026-11-28 21:37:25 PST");
        // Reading order (the bar is sticky, so its box is where it is pinned, not where it reads).
        const handles = await Promise.all([question, due, reason, bar].map(item => item.elementHandle()));
        expect(await page.evaluate(list => list.every((el, at) => at === 0
            || Boolean(list[at - 1].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)), handles)).toBe(true);
        await expect(details.getByText("Context ▸")).toBeVisible();
        await details.getByText("Context ▸").click();
        await expect(details.getByText("Context ▾")).toBeVisible();
        for (const button of [approve, reject]) expect((await button.boundingBox()).height).toBeGreaterThanOrEqual(44);
        if (phone) {
            const sheet = tab.getByRole("dialog", { name: "Node", exact: true });
            await expect(sheet).toBeVisible();
            const width = (await sheet.boundingBox()).width;
            expect((await approve.boundingBox()).width + (await reject.boundingBox()).width).toBeGreaterThan(width * 0.8);
        }
        // The panel's own scroller: the phone sheet body, or the desktop Node panel body.
        const scroller = details.locator("xpath=ancestor::*[contains(@class,'ps-wf-panel-body')][1]");
        expect(await scroller.evaluate(el => el.scrollHeight > el.clientHeight + 100)).toBe(true);
        for (const at of ["top", "middle", "bottom"]) {
            await scroller.evaluate((el, where) => { el.scrollTop = where === "top" ? 0 : where === "bottom" ? el.scrollHeight : el.scrollHeight / 2; }, at);
            expect(await inView(approve, scroller), `Approve in view at ${at}`).toBe(true);
            expect(await inView(reject, scroller), `Reject in view at ${at}`).toBe(true);
        }
        // Tab order: the Reason, then Approve, then Reject.
        await reason.focus();
        await page.keyboard.press("Tab");
        await expect(approve).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(reject).toBeFocused();
        // A reject without its reason sends nothing and moves focus to the Reason.
        await reject.click();
        await expect(reason).toBeFocused();
        await expect(reason).toHaveAttribute("aria-invalid", "true");
        await expect(details.getByRole("alert")).toHaveText("A reject needs a reason.");
        expect(commands).toEqual([]);
        await reason.fill("Region 7 is not ready");
        await reject.click();
        await expect.poll(() => commands.length).toBe(1);
        expect(commands[0].command).toMatchObject({ operation: "approval_respond", approval_id: "nx-consent-1", decision: "rejected", reason: "Region 7 is not ready" });
        // Review R4 (fix 2): until the read catches up, the canonical answered line from the receipt, said once in the view.
        const answeredLine = details.locator("[data-field=approval-answered]");
        await expect(answeredLine).toHaveText("Rejected by a person · Viewer · 11:33 PST · Region 7 is not ready");
        await expect(answeredLine).toHaveAttribute("title", "2026-11-28 11:33:23 PST");
        await expect(bar).toHaveCount(0);
        await expect(page.getByText(/answer accepted/i)).toHaveCount(0);
        await expect(page.locator("[role=status]").filter({ hasText: /Rejected|accepted/i })).toHaveCount(0);
        await expect(page.locator("[data-field=approval-answered]").filter({ visible: true })).toHaveCount(1);
    });
}

test("the pending approval Reason uses the Workflow input colors in dark mode", async ({ page }) => {
    await page.route("**/api/v1/me/profile", route => answer(route, { profileSettings: { themeId: "github-dark" } }));
    const { details } = await openApproval(page, model(), { phone: page.viewportSize().width <= 600 });
    await expect(page.locator("html")).toHaveAttribute("data-ps-theme", "github-dark");
    const reason = details.getByRole("textbox", { name: "Reason (optional)" });
    await expect(reason).not.toHaveCSS("background-color", "rgb(255, 255, 255)");
    const colors = await reason.evaluate(input => {
        const probe = document.createElement("span");
        probe.style.backgroundColor = "var(--ps-background)";
        probe.style.color = "var(--ps-foreground)";
        input.after(probe);
        const expected = getComputedStyle(probe);
        const actual = getComputedStyle(input);
        const result = {
            expected: [expected.backgroundColor, expected.color],
            actual: [actual.backgroundColor, actual.color],
        };
        probe.remove();
        return result;
    });
    expect(colors.actual).toEqual(colors.expected);
});

// Review of b44 (R1): an approval node visited twice, the second visit waiting. The older visit, chosen with ‹, reads its own
// question and answer with no Reason or buttons; the waiting visit keeps them, and nothing was sent.
test("ruling b44 R1: an older approval visit is read-only; the waiting visit keeps its Reason and Approve and Reject", async ({ page }) => {
    const base = model();
    const waiting = base.run.nodeExecutions[0];
    const first = { nodeExecutionId: "nx-consent-1", stateId: "consent", ordinal: 1, state: "completed", outcome: "approved", resultKind: "business",
        winner: "controller", attempts: 0, kvRevision: 1,
        approval: { ...APPROVAL, approvalId: "nx-consent-1", question: "Ship release 4.1?", contextSha256: "b".repeat(64), status: "approved", mayAnswer: false,
            decision: { decidedAt: "2026-11-28T19:00:00Z", decidedBy: { by: "a person", name: "Ada" }, reason: null } } };
    const second = { ...waiting, nodeExecutionId: "nx-consent-2", ordinal: 2, approval: { ...waiting.approval, approvalId: "nx-consent-2" } };
    const { details, commands } = await openApproval(page, { ...base, run: { ...base.run, nodeExecutions: [first, second] } });
    const question = details.locator("[data-field=approval-question]");
    const bar = details.getByRole("group", { name: "Answer" });
    const reason = details.getByRole("textbox", { name: "Reason (optional)" });
    await expect(question).toContainText("Ship release 4.2 to every region?");
    await expect(bar.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await details.getByRole("button", { name: "Older visit", exact: true }).click();
    await expect(question).toHaveText("Ship release 4.1?");
    await expect(details.locator("[data-field=approval-answered]")).toHaveText(/^Approved by a person · Ada · /);
    await expect(bar).toHaveCount(0);
    await expect(reason).toHaveCount(0);
    await expect(details.getByRole("button", { name: /^(Approve|Reject)$/ })).toHaveCount(0);
    await details.getByRole("button", { name: "Newer visit", exact: true }).click();
    await expect(question).toContainText("Ship release 4.2 to every region?");
    await expect(bar.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await expect(reason).toBeVisible();
    expect(commands).toEqual([]);
});

test("a viewer who cannot answer sees no answer controls and a neutral due line", async ({ page }) => {
    const { details } = await openApproval(page, model({ mayAnswer: false }));
    await expect(details.locator("[data-field=approval-due]")).toHaveText("Waiting for an answer · due 21:37 PST");
    await expect(details.getByRole("group", { name: "Answer" })).toHaveCount(0);
    await expect(details.getByRole("button", { name: /^(Approve|Reject)$/ })).toHaveCount(0);
    await expect(details.getByRole("textbox", { name: "Reason (optional)" })).toHaveCount(0);
    await expect(details.getByText("Only the Workflow owner can answer this approval.")).toBeVisible();
});
