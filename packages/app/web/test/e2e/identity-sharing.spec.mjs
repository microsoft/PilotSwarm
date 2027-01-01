import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });
const ID = "11111111-2222-3333-4444-555555555551";
const OWNER = { provider: "dev", subject: "alice" };
const BOB = { provider: "dev", subject: "bob", displayName: "Bob", access: "read" };
const DISABLED = {
    allowed: false,
    reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY",
    reason: "Sharing is off for chats that run as you.",
};
let stub, base;
test.beforeAll(async () => {
    stub = await startStubServer(0, { sessionCount: 2 });
    base = `http://127.0.0.1:${stub.port}`;
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "wait" }); });
test.afterAll(async () => { await new Promise(resolve => stub.server.close(resolve)); });

async function fixture(page, { sharing, visibility = "private", refuseNextVisibility = false, awaitGrants = true }) {
    const state = { sharing, visibility, grants: [{ ...BOB }], writes: [], refused: 0 };
    const row = () => ({
        sessionId: ID, title: "Identity sharing", status: "idle", owner: OWNER, isSystem: false,
        identityId: "user", identityMode: "user", sharing: state.sharing, visibility: state.visibility,
        model: "fixture:model", createdAt: 1785000000000, updatedAt: 1785000000000,
    });
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin !== base) return route.abort("blockedbyclient");
        const reply = result => route.fulfill({ json: { ok: true, result } });
        if (url.pathname === "/api/v1/bootstrap") return route.fulfill({ json: {
            ok: true, workflows: { schema: 1, enabled: true },
            auth: { principal: OWNER, authorization: { role: "user", allowed: true } },
        } });
        if (url.pathname === "/api/v1/management/sessions") return reply({ sessions: [row()], hasMore: false, nextCursor: null });
        if (url.pathname === `/api/v1/sessions/${ID}`) return reply({ ...row(), messages: [], events: [], pendingMessages: [] });
        if (url.pathname === `/api/v1/sessions/${ID}/access`) return reply({
            isSystem: false, canManage: true, canWrite: true, relation: "owner",
            owner: OWNER, visibility: state.visibility, sharing: state.sharing,
        });
        if (url.pathname === `/api/v1/sessions/${ID}/visibility`) {
            const body = request.postDataJSON();
            state.writes.push(["visibility", body.visibility]);
            if (refuseNextVisibility) {
                refuseNextVisibility = false;
                state.sharing = DISABLED;
                state.refused++;
                return route.fulfill({ status: 403, json: {
                    ok: false, code: DISABLED.reasonCode, error: DISABLED.reason,
                    identityId: "user", identityLabel: "Run as me", sharing: DISABLED,
                } });
            }
            state.visibility = body.visibility;
            return reply({ sessionId: ID, visibility: state.visibility });
        }
        if (url.pathname === `/api/v1/sessions/${ID}/shares`) {
            if (request.method() === "GET") return reply(state.grants);
            const body = request.postDataJSON();
            state.writes.push(["grant", body]);
            return reply({});
        }
        if (url.pathname === `/api/v1/sessions/${ID}/shares/revoke`) {
            const body = request.postDataJSON();
            state.writes.push(["revoke", body.user]);
            state.grants = state.grants.filter(g => g.provider !== body.user.provider || g.subject !== body.user.subject);
            return reply({});
        }
        return route.continue();
    });
    await page.goto(`${base}/?session=${ID}`);
    await page.getByRole("button", { name: /^Manage session/ }).first().click();
    const modal = page.locator(".ps-share-modal");
    await modal.getByRole("tab", { name: "Access", exact: true }).click();
    if (awaitGrants) await expect(modal.getByText("Bob", { exact: true })).toBeVisible();
    return { state, modal };
}

test("loading blocked sharing never stages removal of an existing grant", async ({ page }) => {
    const { state, modal } = await fixture(page, { sharing: DISABLED, visibility: "shared_read" });
    const bob = modal.locator(".ps-share-grant-row").filter({ hasText: "Bob" });
    await expect(bob.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
    await expect(bob).not.toContainText("removed on Apply");
    await modal.getByRole("radio").first().check();
    await expect(bob.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
    await expect(bob).not.toContainText("removed on Apply");
    expect(state.writes).toEqual([]);
});

for (const route of ["refused change", "session refresh"]) {
test(`grants that load just as sharing becomes blocked (${route}) are not staged for removal`, async ({ page }) => {
    // The grant list resolves right after the commit that first shows the reason, and that commit is slow.
    await page.addInitScript(({ path, grants }) => {
        for (const name of ["appendChild", "insertBefore"]) {
            const insert = Node.prototype[name];
            Node.prototype[name] = function (node, ...rest) {
                const result = insert.call(this, node, ...rest);
                if (node.matches?.(".ps-share-policy-note") || node.querySelector?.(".ps-share-policy-note")) {
                    for (const end = performance.now() + 50; performance.now() < end;);
                }
                return result;
            };
        }
        const realFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = new URL(typeof input === "string" ? input : input.url ?? String(input), location.href);
            const method = (init?.method ?? input?.method ?? "GET").toUpperCase();
            if (url.pathname !== path || method !== "GET" || window.grantsReleased) return realFetch(input, init);
            await new Promise((resolve) => {
                const observer = new MutationObserver(() => {
                    if (!document.querySelector(".ps-share-policy-note")) return;
                    observer.disconnect();
                    window.grantsReleased = true;
                    resolve();
                });
                observer.observe(document, { childList: true, subtree: true });
            });
            const body = { ok: true, result: grants };
            return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => body, text: async () => JSON.stringify(body) };
        };
    }, { path: `/api/v1/sessions/${ID}/shares`, grants: [BOB] });
    const { state, modal } = await fixture(page, { sharing: { allowed: true }, refuseNextVisibility: route === "refused change", awaitGrants: false });
    await expect(modal.getByText("Bob", { exact: true })).toHaveCount(0);
    if (route === "refused change") {
        await modal.getByRole("radio").nth(2).check();
        await modal.getByRole("button", { name: "Apply", exact: true }).click();
    } else state.sharing = DISABLED;
    await expect(modal.locator('[role="note"]')).toHaveText(DISABLED.reason, { timeout: 20_000 });
    const bob = modal.locator(".ps-share-grant-row").filter({ hasText: "Bob" });
    await expect(bob).toBeVisible();
    await expect(bob).not.toContainText("removed on Apply");
    await expect(bob.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
    await expect(modal.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
    expect(state.writes).toEqual(route === "refused change" ? [["visibility", "shared_write"]] : []);
});
}

test("identity sharing explains disabled controls and allows narrowing and grant removal", async ({ page }) => {
    const { state, modal } = await fixture(page, { sharing: DISABLED, visibility: "shared_read" });
    const reason = modal.locator('[role="note"]');
    await expect(reason).toHaveText(DISABLED.reason);
    for (const index of [1, 2]) {
        await expect(modal.getByRole("radio").nth(index)).toBeDisabled();
        await expect(modal.getByRole("radio").nth(index)).toHaveAttribute("aria-describedby", await reason.getAttribute("id"));
    }
    await expect(modal.getByPlaceholder("Name, email, or id")).toBeDisabled();
    await expect(modal.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
    expect(state.writes).toEqual([]);
    await modal.getByRole("radio").first().check();
    await modal.getByRole("button", { name: "Remove", exact: true }).click();
    await modal.getByRole("button", { name: "Apply", exact: true }).click();
    await expect.poll(() => state.writes).toEqual([["visibility", "private"], ["revoke", { provider: "dev", subject: "bob" }]]);
    await expect(modal.getByText("No changes to apply.", { exact: true })).toBeVisible();
    expect(state.visibility).toBe("private");
    expect(state.grants).toEqual([]);
});

for (const stagedRemoval of [false, true]) {
test(`a stale sharing refusal discards widening drafts and ${stagedRemoval ? "preserves staged" : "allows later"} cleanup`, async ({ page }) => {
    const { state, modal } = await fixture(page, { sharing: { allowed: true }, refuseNextVisibility: true });
    await modal.getByRole("radio").nth(2).check();
    await modal.getByPlaceholder("Name, email, or id").fill("carol");
    await modal.getByRole("button", { name: "Add", exact: true }).click();
    if (stagedRemoval) await modal.locator(".ps-share-grant-row").filter({ hasText: "Bob" }).getByRole("button", { name: "Remove", exact: true }).click();
    await modal.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(modal.locator('[role="note"]')).toHaveText(DISABLED.reason);
    await expect(modal.getByRole("radio").nth(2)).toBeDisabled();
    await expect(modal.getByRole("radio").first()).toBeChecked();
    await expect(modal.getByText("carol", { exact: true })).toHaveCount(0);
    expect(state.refused).toBe(1);
    expect(state.writes).toEqual([["visibility", "shared_write"]]);
    expect(state.visibility).toBe("private");
    if (stagedRemoval) {
        await expect(modal.getByText("removed on Apply", { exact: true })).toBeVisible();
        await expect(modal.getByRole("button", { name: "Apply", exact: true })).toBeEnabled();
    } else {
        await expect(modal.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
        await modal.getByRole("button", { name: "Remove", exact: true }).click();
    }
    await modal.getByRole("button", { name: "Apply", exact: true }).click();
    await expect.poll(() => state.writes).toEqual([["visibility", "shared_write"], ["revoke", { provider: "dev", subject: "bob" }]]);
    await expect(modal.getByText("No changes to apply.", { exact: true })).toBeVisible();
    await expect(modal.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
    expect(state.grants).toEqual([]);
});
}
