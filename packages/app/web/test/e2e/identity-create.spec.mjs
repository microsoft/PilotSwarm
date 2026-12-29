import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });
const IDENTITIES = [
    { id: "personal", label: "Personal identity", default: false },
    { id: "base", label: "Base identity", default: true },
    { id: "unavailable", label: "Unavailable identity", default: false, available: false, unavailableReason: "Setup is required" },
];
let stub, base;
test.beforeAll(async () => {
    stub = await startStubServer(0, { sessionCount: 1 });
    base = `http://127.0.0.1:${stub.port}`;
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "wait" }); });
test.afterAll(async () => { await new Promise(resolve => stub.server.close(resolve)); });

async function fixture(page, { agents = [] } = {}) {
    const state = { creates: [], failure: false, hold: null, identityReads: 0 };
    const created = new Map();
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (url.origin !== base) return route.abort("blockedbyclient");
        const reply = result => route.fulfill({ json: { ok: true, result } });
        if (path === "/api/v1/bootstrap") return route.fulfill({ json: {
            ok: true, workflows: { schema: 1, enabled: true },
            auth: { principal: { provider: "dev", subject: "alice" }, authorization: { allowed: true, role: "user" } },
        } });
        if (path.endsWith("/models")) return reply([{ providerId: "test", modelName: "model", qualifiedName: "test:model" }]);
        if (path.endsWith("/providers")) return reply({ providers: [{ name: "test", typeId: "test", class: "shared", hasCredential: true, usableByMe: true }] });
        if (path.endsWith("/providers/status")) return reply({ providers: [] });
        if (path.endsWith("/defaults")) return reply({});
        if (path === "/api/v1/agents") return reply(agents);
        if (path === "/api/v1/workflow-definitions/catalog") return reply([]);
        if (path === "/api/v1/identities/bindable") {
            state.identityReads++;
            if (state.hold) await state.hold.promise;
            if (state.failure) return route.fulfill({ status: 503, json: {
                ok: false, error: { code: "IDENTITY_LOOKUP_UNAVAILABLE", message: "Identity discovery unavailable" },
            } });
            return reply({ identities: IDENTITIES });
        }
        if (request.method() === "POST" && path.startsWith("/api/v1/sessions")) {
            const body = request.postDataJSON();
            state.creates.push({ path, body });
            const id = `99999999-2222-3333-4444-${String(state.creates.length).padStart(12, "0")}`;
            const row = { sessionId: id, title: "Created session", status: "idle", identityId: body.identity,
                owner: { provider: "dev", subject: "alice" }, sharing: { allowed: false },
                events: [], messages: [], pendingMessages: [] };
            created.set(id, row);
            return reply(row);
        }
        const sessionId = path.match(/^\/api\/v1\/sessions\/([^/]+)$/)?.[1];
        if (created.has(sessionId)) return reply(created.get(sessionId));
        return route.continue();
    });
    await page.goto(`${base}/?session=11111110-2222-3333-4444-555555555550`);
    await expect(page.locator(".ps-prompt-input")).toBeVisible();
    return state;
}

async function openPicker(page) {
    await page.getByRole("button", { name: "New session — choose model and agent", exact: true }).click();
    await expect(page.getByText("Select model for new session", { exact: true })).toBeVisible();
    await page.keyboard.press("Enter");
    const modal = page.locator(".ps-modal");
    await expect(modal.getByRole("button", { name: "Create Session", exact: true })).toBeVisible();
    return modal;
}

test("generic-only creation retains identity selection, default reset and exact create request", async ({ page }) => {
    const state = await fixture(page);
    let modal = await openPicker(page);
    await expect(modal.getByRole("radio", { name: "Base identity", exact: true })).toBeChecked();
    await expect(modal.getByRole("radio", { name: /Unavailable identity/ })).toBeDisabled();
    expect(state.creates).toEqual([]);
    await modal.getByRole("radio", { name: "Personal identity", exact: true }).check();
    await modal.locator(".ps-modal-close").click();
    modal = await openPicker(page);
    await expect(modal.getByRole("radio", { name: "Base identity", exact: true })).toBeChecked();
    await modal.getByRole("radio", { name: "Personal identity", exact: true }).check();
    await modal.getByRole("button", { name: "Create Session", exact: true }).click();
    await expect.poll(() => state.creates.length).toBe(1);
    expect(state.creates[0]).toEqual({
        path: "/api/v1/sessions/with-identity", body: { model: "test:model", identity: "personal" },
    });
    await expect(page.locator(".ps-chat-panel")).toContainText("Created session");
});

test("loading or failed discovery sends no create and retry requires a fresh explicit confirmation", async ({ page }) => {
    const state = await fixture(page, { agents: [{ name: "alpha", title: "Alpha", runAsMe: { eligible: true } }] });
    state.hold = Promise.withResolvers();
    let modal;
    try {
        modal = await openPicker(page);
        await expect(modal.locator(".ps-identity-message")).toContainText(/loading/i);
        await expect(modal.getByRole("button", { name: "Create Session", exact: true })).toBeDisabled();
        await page.keyboard.press("Enter");
        expect(state.creates).toEqual([]);
        state.failure = true;
    } finally {
        state.hold.resolve();
        state.hold = null;
    }
    await expect(modal.getByRole("alert")).toBeVisible();
    await expect(modal.getByRole("button", { name: "Create Session", exact: true })).toBeDisabled();
    await page.keyboard.press("Enter");
    expect(state.creates).toEqual([]);
    state.failure = false;
    await modal.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(modal.getByRole("radio", { name: "Base identity", exact: true })).toBeChecked();
    expect(state.creates).toEqual([]);
    await modal.locator(".ps-modal-list-button", { hasText: "Generic Session" }).click();
    await modal.getByRole("button", { name: "Create Session", exact: true }).click();
    await expect.poll(() => state.creates.length).toBe(1);
    expect(state.creates[0].path).toBe("/api/v1/sessions/with-identity");
    expect(state.creates[0].body.identity).toBe("base");
    await expect(page.locator(".ps-chat-panel")).toContainText("Created session");
});

test("an agent that cannot use the chosen identity keeps the choice, says why and creates nothing", async ({ page }) => {
    const reason = "Off for this identity: create_work_pod (uses the deployment's own credentials)";
    const state = await fixture(page, { agents: [{ name: "alpha", title: "Alpha", runAsMe: { eligible: false, reason } }] });
    const modal = await openPicker(page), create = modal.getByRole("button", { name: "Create Session", exact: true });
    await modal.locator(".ps-modal-list-button", { hasText: "Generic Session" }).click();
    await modal.getByRole("radio", { name: "Personal identity", exact: true }).check();
    await modal.locator(".ps-modal-list-button", { hasText: "Alpha" }).click();
    await expect(modal.getByRole("radio", { name: /Personal identity/ })).toBeChecked();
    await expect(modal.getByRole("alert")).toContainText("Alpha cannot run with Personal identity.");
    await expect(modal.getByRole("alert")).toContainText("create_work_pod");
    await expect(create).toBeDisabled();
    await page.keyboard.press("Enter");
    expect(state.creates).toEqual([]);
    await modal.getByRole("radio", { name: "Base identity", exact: true }).check();
    await expect(modal.getByRole("alert")).toHaveCount(0);
    await create.click();
    await expect.poll(() => state.creates.length).toBe(1);
    expect(state.creates[0].body.identity).toBe("base");
});
