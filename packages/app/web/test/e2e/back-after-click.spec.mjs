// Back right after a click on a session goes back one session, not two.
//
// Selector: npx playwright test test/e2e/back-after-click.spec.mjs (from packages/app/web, after build).
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 4 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });
const idOf = (i) => `1111111${i}-2222-3333-4444-55555555555${i}`;
const rowOf = (page, i) => page.locator(`.ps-session-list-button[data-session-id="${idOf(i)}"]`);

test("Back in the same moment as a click counts that click", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    // The history belongs to a person, so the page needs one.
    const answers = { "/bootstrap": { auth: { principal: { provider: "none", subject: "test", email: "test@example.com" }, authorization: { allowed: true, role: "user" } } },
        "/me/profile": { isAdmin: false, profileSettings: {} } };
    await page.route("**/api/v1/**", (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const path = Object.keys(answers).find((end) => pathname.endsWith(end));
        return path ? route.fulfill({ json: { ok: true, result: answers[path] } }) : route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${idOf(0)}`);
    const chat = page.locator(".ps-chat-panel:visible");
    await expect(chat.locator("textarea")).toBeVisible();
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).some((key) => key.startsWith("pilotswarm.view-history.v1:")))).toBe(true);
    await rowOf(page, 1).click();
    await expect(chat).toContainText("Session 1");
    await page.waitForTimeout(100);
    await rowOf(page, 2).evaluate((row) => {
        row.click();
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "-", code: "Minus", altKey: true, bubbles: true, cancelable: true }));
    });
    await expect(chat).toContainText("Session 1");
    await expect(page.getByRole("button", { name: /^Forward to Session 2/ })).toBeEnabled();
});

test("toolbar Back click in the same moment as a session click counts that click", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    const answers = { "/bootstrap": { auth: { principal: { provider: "none", subject: "test", email: "test@example.com" }, authorization: { allowed: true, role: "user" } } },
        "/me/profile": { isAdmin: false, profileSettings: {} } };
    await page.route("**/api/v1/**", (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const path = Object.keys(answers).find((end) => pathname.endsWith(end));
        return path ? route.fulfill({ json: { ok: true, result: answers[path] } }) : route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${idOf(0)}`);
    const chat = page.locator(".ps-chat-panel:visible");
    await expect(chat.locator("textarea")).toBeVisible();
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).some((key) => key.startsWith("pilotswarm.view-history.v1:")))).toBe(true);
    await rowOf(page, 1).click();
    await expect(chat).toContainText("Session 1");
    const backButton = page.getByRole("button", { name: /^Back to .*\((Alt|Option)\+/ });
    await expect(backButton).toBeEnabled();
    await page.waitForTimeout(100);
    await page.evaluate((targetId) => {
        const row = document.querySelector(`.ps-session-list-button[data-session-id="${targetId}"]`);
        const back = Array.from(document.querySelectorAll("button"))
            .find((btn) => /^Back to .*\((Alt|Option)\+/.test(btn.getAttribute("aria-label") || btn.textContent || ""));
        if (!row || !back) throw new Error("missing session row or Back button");
        row.click();
        back.click();
    }, idOf(2));
    await expect(chat).toContainText("Session 1");
    await expect(page.getByRole("button", { name: /^Forward to Session 2/ })).toBeEnabled();
});
