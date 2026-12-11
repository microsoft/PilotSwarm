import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });
let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 2 }); });
test.afterAll(async () => { if (stub) await new Promise(resolve => stub.server.close(resolve)); });
const workspace = "11111111-2222-3333-4444-555555555555";
const modelId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const tenant = "99999999-8888-7777-6666-555555555555";
const link = `https://app.powerbi.com/groups/${workspace}/datasets/${modelId}/details?ctid=${tenant}&experience=power-bi`;
const target = "11111111-2222-3333-4444-555555555551";

async function fixture(page, { width = 1440, themeId = "workspace-dark", reading = true, failSave = false, failSend = false, failLoad = false, admin = false, legacyModels } = {}) {
    let settings = { themeId, chatReading: { on: reading, width: 1100, align: "left", pad: 20 }, ...(legacyModels ? { semanticModels: legacyModels } : {}) };
    const catalog = { user: { revision: "0", presets: [] }, shared: { revision: "0", presets: [] }, canManageShared: admin };
    const sends = [];
    const control = { failSave, failSend, failLoad, catalogWrites: 0 };
    await page.route("**/api/v1/**", async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        const answer = result => route.fulfill({ json: { ok: true, result } });
        if (path.endsWith("/mcp-presets")) {
            if (request.method() === "GET") {
                if (control.failLoad) return route.fulfill({ status: 503, json: { ok: false, error: "Catalog unavailable" } });
                return answer(catalog);
            }
            control.catalogWrites++;
            const input = request.postDataJSON();
            if (control.failSave) return route.fulfill({ status: 503, json: { ok: false, error: "Catalog unavailable" } });
            if (input.scope === "shared" && !admin) return route.fulfill({ status: 403, json: { ok: false, error: "Administrator required" } });
            if (input.expectedRevision !== catalog[input.scope].revision) return route.fulfill({ status: 409, json: { ok: false, error: "The catalog changed. Reload models before saving again." } });
            catalog[input.scope] = { revision: String(Number(input.expectedRevision) + 1), presets: input.presets };
            return answer(catalog[input.scope]);
        }
        if (path.endsWith("/me/profile")) return answer({ isAdmin: admin, profileSettings: settings });
        if (path.endsWith("/me/profile/settings")) {
            settings = structuredClone(request.postDataJSON().settings);
            return answer({ profileSettings: settings });
        }
        if (/\/sessions\/[^/]+\/messages$/.test(path)) {
            if (control.failSend) return route.fulfill({ status: 403, json: { ok: false, error: "Session is read-only" } });
            sends.push({ path, ...request.postDataJSON() });
            return answer({ queued: true });
        }
        return route.fallback();
    });
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    await page.goto(`http://127.0.0.1:${stub.port}`);
    return { settings: () => settings, models: () => catalog.user.presets.map(preset => preset.metadata.model), catalog, sends, control };
}
const dialog = page => page.getByRole("dialog", { name: "Semantic models", exact: true });
async function open(page) {
    await page.getByRole("button", { name: "Semantic models", exact: true }).click();
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByLabel("Display name", { exact: true })).toBeEnabled();
}
async function add(page) {
    await page.getByLabel("Display name", { exact: true }).fill("Sales model");
    await page.getByLabel("Semantic model link", { exact: true }).fill(link);
    await page.getByText("Extracted MCP parameters", { exact: true }).click();
    await expect(dialog(page).locator("pre")).toContainText('"operation": "ConnectFabric"');
    await expect(dialog(page).locator("pre")).toContainText(tenant);
    await page.getByRole("button", { name: "Add model", exact: true }).click();
}
async function fits(page) {
    const box = await dialog(page).boundingBox(), viewport = page.viewportSize();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.height).toBeLessThanOrEqual(viewport.height);
    expect(await dialog(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
}

for (const width of [1440, 390]) for (const themeId of ["workspace-dark", "win95"]) for (const reading of [true, false]) {
    test(`manage models ${width} ${themeId} reading=${reading}`, async ({ page }) => {
        const f = await fixture(page, { width, themeId, reading });
        await open(page);
        await fits(page);
        await add(page);
        await expect.poll(() => f.models().length).toBe(1);
        await expect(dialog(page)).toContainText("Models saved for only me.");
        expect(f.models()[0].url).not.toContain("experience=");
        expect(f.settings().chatReading.on).toBe(reading);
        expect(f.sends).toHaveLength(0);
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        await page.getByLabel("Display name", { exact: true }).fill("Forecast model");
        await page.getByRole("button", { name: "Save model changes", exact: true }).click();
        await expect.poll(() => f.models()[0]?.name).toBe("Forecast model");
        await page.getByRole("button", { name: "Close semantic models", exact: true }).click();
        await page.getByRole("button", { name: /^(Settings|Admin [Cc]onsole)$/ }).click();
        await expect(page.locator(".ps-admin-console")).toBeVisible();
        await page.getByRole("button", { name: "Semantic models", exact: true }).click();
        await expect(dialog(page)).toContainText("Forecast model");
        await page.getByRole("button", { name: "Close semantic models", exact: true }).click();
        await page.getByRole("button", { name: width < 600 ? "Back to Sessions" : /^Close (settings|Settings)$/ }).click();
        await expect(page.locator(".ps-admin-console")).not.toBeVisible();
        await open(page);
        await expect(dialog(page)).toContainText("Forecast model");
        await page.getByRole("button", { name: "Close semantic models", exact: true }).click();
        await page.reload();
        await open(page);
        await fits(page);
        await expect(dialog(page)).toContainText("Forecast model");
        await page.getByLabel("Connection target session", { exact: true }).selectOption(target);
        await page.getByRole("button", { name: "Connect in session", exact: true }).click();
        await expect(dialog(page)).toContainText("Connection request queued");
        expect(f.sends).toHaveLength(1);
        expect(f.sends[0].path).toBe(`/api/v1/sessions/${target}/messages`);
        expect(f.sends[0].prompt).toContain('"operation": "ConnectFabric"');
        expect(f.sends[0].prompt).toContain(tenant);
        expect(f.sends[0].options).toEqual({ enqueueOnly: true });
        await page.getByRole("button", { name: "Remove", exact: true }).click();
        await expect(dialog(page)).toContainText("Power BI model and any active MCP connection are untouched");
        await page.getByRole("button", { name: "Keep model", exact: true }).click();
        expect(f.models()).toHaveLength(1);
        await page.getByRole("button", { name: "Remove", exact: true }).click();
        await page.getByRole("button", { name: "Confirm remove", exact: true }).click();
        await expect.poll(() => f.models().length).toBe(0);
        expect(f.sends).toHaveLength(1);
        await page.reload();
        await open(page);
        await expect(dialog(page)).toContainText("No saved semantic models.");
    });
}

test("drop a link, reject duplicates and report persistence and authorization failures", async ({ page }) => {
    const f = await fixture(page, { failSave: true, failSend: true });
    await open(page);
    await page.getByLabel("Display name", { exact: true }).fill("Sales");
    await page.getByLabel("Semantic model link", { exact: true }).dispatchEvent("drop", {
        dataTransfer: await page.evaluateHandle(url => { const data = new DataTransfer(); data.setData("text/uri-list", `# link\n${url}`); return data; }, link),
    });
    await page.getByRole("button", { name: "Add model", exact: true }).click();
    await expect(dialog(page)).toContainText("Catalog unavailable");
    expect(f.models()).toHaveLength(0);
    await page.getByLabel("Connection target session", { exact: true }).selectOption(target);
    await expect(page.getByRole("button", { name: "Connect in session", exact: true })).toHaveCount(0);
    f.control.failSave = false;
    await page.getByRole("button", { name: "Add model", exact: true }).click();
    await expect.poll(() => f.models().length).toBe(1);
    await add(page);
    await expect(dialog(page)).toContainText("already saved");
    await page.getByRole("button", { name: "Connect in session", exact: true }).click();
    await expect(dialog(page)).toContainText("Session is read-only");
    await expect(dialog(page)).not.toContainText("Connection request queued");
    expect(f.sends).toHaveLength(0);
});

test("dialog keeps keyboard focus and rejects report links without changing profile", async ({ page }) => {
    const f = await fixture(page);
    await open(page);
    await page.getByLabel("Display name", { exact: true }).fill("Report");
    await page.getByLabel("Semantic model link", { exact: true }).fill(link.replace("/datasets/", "/reports/"));
    await expect(dialog(page)).toContainText("Report, sharing and My workspace links");
    await expect(page.getByRole("button", { name: "Add model", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Close semantic models", exact: true }).focus();
    await page.keyboard.press("Shift+Tab");
    expect(await dialog(page).evaluate(node => node.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Semantic models", exact: true })).toBeFocused();
    expect(f.models()).toHaveLength(0);
    expect(f.sends).toHaveLength(0);
});

test("failed initial catalog load cannot overwrite saved models with an empty list", async ({ page }) => {
    const f = await fixture(page, { failLoad: true });
    await page.getByRole("button", { name: "Semantic models", exact: true }).click();
    await expect(dialog(page)).toContainText("Could not load models");
    await expect(page.getByLabel("Display name", { exact: true })).toBeDisabled();
    expect(f.control.catalogWrites).toBe(0);
    f.control.failLoad = false;
    await page.getByRole("button", { name: "Reload models", exact: true }).click();
    await expect(page.getByLabel("Display name", { exact: true })).toBeEnabled({ timeout: 10000 });
    await add(page);
    await expect.poll(() => f.models().length).toBe(1);
});

for (const width of [1440, 390]) test(`shared and personal scopes, manual models, default inclusion, and discovery ${width}`, async ({ page }) => {
    const f = await fixture(page, { width, admin: true });
    await open(page);
    await page.getByLabel("Available to", { exact: true }).selectOption("shared");
    await page.getByLabel("Add using", { exact: true }).selectOption("names");
    await page.getByLabel("Display name", { exact: true }).fill("Everyone sales");
    await page.getByLabel("Workspace name", { exact: true }).fill("Contoso analytics");
    await page.getByLabel("Semantic model name", { exact: true }).fill("Sales performance");
    await page.getByRole("button", { name: "Add model", exact: true }).click();
    await expect.poll(() => f.catalog.shared.presets.length).toBe(1);
    expect(f.catalog.shared.presets[0].enabledByDefault).toBe(true);
    await page.getByLabel("Available to", { exact: true }).selectOption("user");
    await page.getByLabel("Add using", { exact: true }).selectOption("ids");
    await page.getByLabel("Display name", { exact: true }).fill("My forecast");
    await page.getByLabel("Workspace ID", { exact: true }).fill(workspace);
    await page.getByLabel("Semantic model ID", { exact: true }).fill(modelId);
    await page.getByLabel("Include in agent's default MCP model list").uncheck();
    await page.getByRole("button", { name: "Add model", exact: true }).click();
    await expect.poll(() => f.catalog.user.presets.length).toBe(1);
    expect(f.catalog.user.presets[0].enabledByDefault).toBe(false);
    await expect(dialog(page)).toContainText("Manual connection only");
    await page.getByLabel("Show models", { exact: true }).selectOption("shared");
    await expect(dialog(page).getByRole("listitem")).toHaveCount(1);
    await expect(dialog(page)).not.toContainText("My forecast");
    await page.getByLabel("Show models", { exact: true }).selectOption("all");
    await page.getByLabel("Find a model", { exact: true }).fill("forecast");
    await expect(dialog(page).getByRole("listitem")).toHaveCount(1);
    await page.getByLabel("Find a model", { exact: true }).clear();
    await page.getByLabel("Connection target session", { exact: true }).selectOption(target);
    await page.getByText("Discover Power BI models through an agent", { exact: true }).click();
    await page.getByLabel("Discovery workspace name", { exact: true }).fill("Contoso analytics");
    await page.getByRole("button", { name: "List Power BI models", exact: true }).click();
    await expect(dialog(page)).toContainText("Model discovery request queued");
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0].prompt).toContain("database_operations");
    expect(f.sends[0].options).toEqual({ enqueueOnly: true });
    await fits(page);
    await page.reload(); await open(page);
    await expect(dialog(page)).toContainText("Everyone sales");
    await expect(dialog(page)).toContainText("My forecast");
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    await expect(page.getByLabel("Available to", { exact: true })).toBeDisabled();
    await page.getByLabel("Display name", { exact: true }).fill("Everyone forecast");
    f.catalog.shared.revision = "2";
    await page.getByRole("button", { name: "Save model changes", exact: true }).click();
    await expect(dialog(page)).toContainText("The catalog changed");
    expect(f.catalog.shared.presets[0].name).toBe("Everyone sales");
    await page.getByRole("button", { name: "Reload models", exact: true }).click();
    await page.getByRole("button", { name: "Save model changes", exact: true }).click();
    await expect.poll(() => f.catalog.shared.presets[0].name).toBe("Everyone forecast");
});

test("ordinary users can use but cannot edit shared models", async ({ page }) => {
    const f = await fixture(page);
    const { semanticModelPreset } = await import("../../src/semantic-models/powerbi.js");
    f.catalog.shared.presets = [semanticModelPreset({ name: "Shared sales", url: link })];
    await open(page);
    await expect(dialog(page)).toContainText("Shared sales");
    await expect(page.getByLabel("Available to", { exact: true }).locator('option[value="shared"]')).toHaveJSProperty("disabled", true);
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
    await expect(dialog(page)).toContainText("Managed by an administrator");
    await page.getByLabel("Connection target session", { exact: true }).selectOption(target);
    await page.getByRole("button", { name: "Connect in session", exact: true }).click();
    await expect(dialog(page)).toContainText("Connection request queued");
    expect(f.control.catalogWrites).toBe(0);
});

test("legacy profile models migrate only through an explicit personal import", async ({ page }) => {
    const f = await fixture(page, { legacyModels: [{ name: "Previous prototype model", url: link, serverName: "powerbi-modeling-mcp" }] });
    await open(page);
    const button = page.getByRole("button", { name: "Import existing profile models", exact: true });
    await expect(button).toBeVisible();
    expect(f.control.catalogWrites).toBe(0);
    await button.click();
    await expect.poll(() => f.catalog.user.presets.length).toBe(1);
    expect(f.catalog.shared.presets).toHaveLength(0);
    await expect(dialog(page)).toContainText("Previous prototype model");
    await page.reload(); await open(page);
    await expect(button).toHaveCount(0);
    await expect(dialog(page)).toContainText("Previous prototype model");
});
