// The Workspace tab of a sandboxed session: the home folder belongs to the person, so everything in it can change. Only the
// folder that the sandbox has mounted, ".sandbox/aks", and the ".sandbox" above it keep their name and place (`fixed`).
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

const sessionId = "11111110-2222-3333-4444-555555555550";
const FIXED = [".sandbox", ".sandbox/aks"];
const SKILLS = ".sandbox/aks/.github/skills";
const WRITES_HERE = "The agent of this session writes here. It can only read the rest of your home folder.";
let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

/** Ana's home on the server. It marks and refuses as the real one does. */
function homeOfAna() {
    const dirs = new Set([".github", ".github/skills", ".sandbox", ".sandbox/aks", ".sandbox/aks/.github", SKILLS, ...["big-data", "cart-report", "with-link"].map((name) => `${SKILLS}/${name}`), ".sandbox/aks/cart", ".sandbox/docker", "notes"]);
    const files = new Set([`${SKILLS}/cart-report/SKILL.md`, ".sandbox/aks/result.txt", "notes/todo.md"]);
    const changes = [];
    const inside = (path, one) => one === path || one.startsWith(`${path}/`);
    const calls = {
        list: ({ path }) => ({ readOnly: false, truncated: false, entries: [...[...dirs].map((one) => [one, "dir"]), ...[...files].map((one) => [one, "file"])]
            .filter(([one]) => one.slice(0, Math.max(0, one.lastIndexOf("/"))) === (path ?? ""))
            .map(([one, kind]) => ({ name: one.split("/").at(-1), kind, size: 1, mtimeMs: 1, ...(FIXED.includes(one) ? { fixed: true } : {}) })) }),
        read: () => ({ contentBase64: "", size: 0, etag: "e1", readOnly: false }),
        write: ({ path }) => { files.add(path); changes.push(`write ${path}`); return { etag: "e1", size: 0 }; },
        delete: ({ path }) => {
            for (const set of [dirs, files]) for (const one of [...set]) if (inside(path, one)) set.delete(one);
            changes.push(`delete ${path}`);
            return {};
        },
        move: ({ path, toPath }) => {
            for (const set of [dirs, files]) for (const one of [...set]) if (inside(path, one)) { set.delete(one); set.add(toPath + one.slice(path.length)); }
            changes.push(`move ${path} ${toPath}`);
            return {};
        },
    };
    const refuse = (code, message) => ({ status: 400, json: { ok: false, error: { code, message } } });
    return { changes, answer: (call) => {
        // A move out of the sandbox's folder is a copy: it has a size limit, and takes no link.
        if (call.op === "move" && call.path.endsWith("/big-data")) return refuse("WORKSPACE_FILES_TOO_LARGE", "moving out of a sandbox's folder copies the files; the limit is 20 MB in all");
        if (call.op === "move" && call.path.endsWith("/with-link")) return refuse("WORKSPACE_FILES_PATH_INVALID", "it has a link (\"out\"), and a link from a sandbox is not moved out");
        if (["delete", "move"].includes(call.op) && FIXED.includes(call.path)) return refuse("WORKSPACE_FILES_READ_ONLY", "the folder or file is read-only");
        return { json: { ok: true, result: calls[call.op]?.(call) ?? {} } };
    } };
}

async function openHome({ page, isMobile, git = null, more = [] }) {
    const home = homeOfAna();
    await page.route("**/api/portal-config", (route) => route.fulfill({ json: { ok: true, portal: { branding: { title: "PilotSwarm", pageTitle: "PilotSwarm" }, workspaceFiles: true } } }));
    await page.route(`**/management/sessions/${sessionId}/workspace/folders`, (route) => route.fulfill({ json: { ok: true, result: { enabled: true, git: Boolean(git), maxBytes: 1_000_000, folders: [
        { id: "working", name: "home", role: "working", home: true, root: "home", folder: "users/ana", available: true, readOnly: true, writableSubfolder: ".sandbox/aks" }, ...more,
    ] } } }));
    await page.route(`**/management/sessions/${sessionId}/workspace/files`, async (route) => {
        const { call } = route.request().postDataJSON();
        if (call.op !== "git") return route.fulfill(home.answer(call));
        const result = await git?.(call) ?? {};
        return route.fulfill(result.refused ? { status: 400, json: { ok: false, error: { code: "INVALID_INPUT", message: result.refused } } } : { json: { ok: true, result } });
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${sessionId}`);
    await page.getByRole("button", { name: "Show canvas" }).click();
    await page.getByRole("tab", { name: isMobile ? "The session's folders and files" : "Workspace" }).click();
    const row = (path) => page.getByRole("tree", { name: "Files in home" }).locator(`[data-key="${encodeURIComponent(`working\u0000${path}`)}"]`);
    const open = async (...paths) => { for (const path of paths) await row(path).locator(".ps-ws-twisty").click(); };
    const offered = async (path) => {
        await expect(row(path)).toBeVisible();
        const labels = await row(path).locator(".ps-ws-row-actions button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label").split(" ")[0]));
        return { labels, draggable: await row(path).getAttribute("draggable") };
    };
    return { ...home, row, open, offered };
}

async function changeHome({ page, isMobile }) {
    const { changes, row, open } = await openHome({ page, isMobile });
    // Nothing is locked, and the person writes home from the tab of a sandboxed session.
    await expect(row(".sandbox")).toBeVisible();
    await expect(page.locator(".ps-ws-row-lock")).toHaveCount(0);
    await page.getByRole("button", { name: "New file", exact: true }).click();
    await page.getByRole("textbox", { name: "New file name" }).fill("AGENTS.md");
    await page.keyboard.press("Enter");
    await expect(row("AGENTS.md")).toBeVisible();
    expect(changes).toEqual(["write AGENTS.md"]);

    // One mark, on the folder where the agent writes. A tap says what it means, because a finger gets no tooltip.
    await open(".sandbox", ".sandbox/aks", ".sandbox/aks/.github", SKILLS, ".github");
    await expect(page.getByRole("button", { name: WRITES_HERE })).toHaveCount(1);
    const mark = row(".sandbox/aks").getByRole("button", { name: WRITES_HERE });
    await expect(mark).toHaveAttribute("title", WRITES_HERE);
    await mark.click();
    await expect(page.getByRole("status").filter({ hasText: WRITES_HERE })).toBeVisible();

    // The person drags the skill of the agent into the own skills. Playwright has no drag with a finger, so on a phone it gets a new name.
    if (isMobile) {
        await row(`${SKILLS}/cart-report`).click();
        await row(`${SKILLS}/cart-report`).getByRole("button", { name: "Rename cart-report" }).click();
        await page.getByRole("textbox", { name: "New name" }).fill("cart-summary");
        await page.keyboard.press("Enter");
        await expect(row(`${SKILLS}/cart-summary`)).toBeVisible();
        expect(changes.at(-1)).toBe(`move ${SKILLS}/cart-report ${SKILLS}/cart-summary`);
    } else {
        await row(`${SKILLS}/cart-report`).dragTo(row(".github/skills"));
        await expect.poll(() => changes.at(-1)).toBe(`move ${SKILLS}/cart-report .github/skills/cart-report`);
        await expect(row(`${SKILLS}/cart-report`)).toHaveCount(0);
        await open(".github/skills");
        await expect(row(".github/skills/cart-report")).toBeVisible();
    }
}

async function keepMounted({ page, isMobile }) {
    const { changes, row, open, offered } = await openHome({ page, isMobile });
    await open(".sandbox");
    for (const path of FIXED) {
        expect(await offered(path), path).toEqual({ labels: ["New", "Upload", "Download"], draggable: "false" });
        await row(path).focus();
        await page.keyboard.press("F2");
        await expect(page.getByRole("textbox", { name: "New name" })).toHaveCount(0);
        await page.keyboard.press("Delete");
        await expect(page.getByRole("dialog")).toHaveCount(0);
    }
    for (const path of ["notes", ".github", ".sandbox/docker"]) {
        expect(await offered(path), path).toEqual({ labels: ["New", "Upload", "Download", "Rename", "Delete"], draggable: "true" });
    }
    // Several rows picked: only those that can go are deleted, and with the mounted ones alone there is no Delete.
    const pick = async (...paths) => { await page.keyboard.press("Escape"); for (const path of paths) await row(path).click({ modifiers: ["ControlOrMeta"] }); };
    const remove = page.getByRole("toolbar", { name: "Selected items" }).getByRole("button", { name: "Delete" });
    await row(".sandbox").focus();
    await pick(...FIXED);
    await expect(page.locator(".ps-ws-picked-count")).toHaveText("2 selected");
    await expect(remove).toBeDisabled();
    await pick(...FIXED, "notes");
    await expect(page.locator(".ps-ws-picked-count")).toHaveText("3 selected");
    await remove.click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(row("notes")).toHaveCount(0);
    expect(changes).toEqual(["delete notes"]);
}

async function sayWhatStays({ page, isMobile }) {
    const { changes, row, open } = await openHome({ page, isMobile });
    await open(".sandbox", ".sandbox/aks", ".sandbox/aks/.github", SKILLS, ".github");
    const names = ["big-data", "cart-report", "with-link"];
    for (const name of names) await row(`${SKILLS}/${name}`).click({ modifiers: ["ControlOrMeta"] });
    // Row by row as the browser fires them, because Playwright has no drag with a finger.
    const data = await page.evaluateHandle(() => new DataTransfer());
    await row(`${SKILLS}/cart-report`).dispatchEvent("dragstart", { dataTransfer: data });
    await row(".github/skills").dispatchEvent("drop", { dataTransfer: data });
    const notice = page.getByRole("alert").filter({ hasText: "not moved" });
    await expect(notice).toHaveText("Moved cart-report. big-data was not moved. Too large: moving out of a sandbox's folder copies the files; the limit is 20 MB in all. "
        + "with-link was not moved. It has a link (\"out\"), and a link from a sandbox is not moved out.");
    // The whole text shows, inside the window.
    expect(await notice.evaluate((box) => box.scrollHeight <= box.clientHeight && box.scrollWidth <= box.clientWidth)).toBe(true);
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(row(`${SKILLS}/cart-report`)).toHaveCount(0);
    for (const name of ["big-data", "with-link"]) await expect(row(`${SKILLS}/${name}`)).toBeVisible();
    expect(changes).toEqual([`move ${SKILLS}/cart-report .github/skills/cart-report`]);
}

/** On the Worker, no Git below ".sandbox". A finger gets no tooltip, so there the reason is text. */
async function sayWhyGitIsOff({ page, isMobile }) {
    const reason = "A sandbox can change this repository, so Git runs only inside a sandbox. Open it in a session with this sandbox.";
    await openHome({ page, isMobile, git: (call) => (call.what === "repos" ? { repos: [".sandbox/aks"] } : { repo: true, available: false, reason }) });
    await expect(page.locator(".ps-ws-pill", { hasText: "Git off" })).toHaveAttribute("title", reason);
    await expect(page.locator(".ps-ws-git-off-reason")).toBeVisible({ visible: Boolean(isMobile) });
    await expect(page.locator(".ps-ws-git-off-reason")).toHaveText(reason);
}

/** In a sandbox, Git runs as a command. As the real server does, this one refuses a call without an ID of its own. */
async function showGitOfTheSandbox({ page, isMobile }) {
    const repo = ".sandbox/aks/cart", ids = [];
    // Only HTTPS and localhost have crypto.randomUUID.
    await page.addInitScript(() => { delete Crypto.prototype.randomUUID; });
    const { row, open } = await openHome({ page, isMobile, git: (call) => {
        if (call.what === "repos") return { top: false, repos: [repo], truncated: false };
        if (!call.operationId || ids.includes(call.operationId)) return { refused: "Managed portal workspace Git commands require a client-supplied operationId." };
        ids.push(call.operationId);
        return { repo: true, branch: "fix-totals", head: "a".repeat(40), upstream: null, ahead: 0, behind: 0, since: null, files: [], state: null, stash: null };
    } });
    await open(".sandbox", ".sandbox/aks");
    await row(repo).click();
    await expect(page.locator(".ps-ws-branch")).toContainText("fix-totals");
    // The tab looks again every 10 seconds.
    await expect.poll(() => ids.length, { timeout: 15_000 }).toBeGreaterThan(1);
    await expect(page.locator(".ps-ws-branch")).toContainText("fix-totals");
}

/** The timer asks Git once a minute, because each question is a few commands in the sandbox. What the person or the agent did shows at once. */
async function askGitSparingly({ page, isMobile }) {
    const repo = ".sandbox/aks/cart", session = { status: "running", toolsSandbox: { kind: "dedicated", profileId: "linux", computeState: "running" } };
    let asked = 0, files = [];
    await page.clock.install();
    await page.route(/\/api\/v1\/(management\/)?sessions(\/[^/]+)?(\?.*)?$/, async (route) => {
        const response = await route.fetch(), body = await response.json();
        for (const one of [body.result, ...(body.result?.sessions ?? [])]) if (one?.sessionId === sessionId) Object.assign(one, session);
        return route.fulfill({ response, json: body });
    });
    const { row, open } = await openHome({ page, isMobile, git: (call) => {
        if (call.what === "repos") return { top: false, repos: [repo], truncated: false };
        if (call.what === "status") asked += 1;
        return { repo: true, branch: "fix-totals", head: "a".repeat(40), upstream: null, ahead: 0, behind: 0, since: null, files, state: null, stash: null };
    } });
    await open(".sandbox", ".sandbox/aks");
    await row(repo).click();
    await expect(page.locator(".ps-ws-branch")).toContainText("fix-totals");
    await page.clock.fastForward(2_000);
    const pass = async (seconds) => { for (let i = 0; i < seconds; i += 5) { await page.clock.fastForward(5_000); await page.waitForTimeout(60); } };
    const atFirst = asked;
    await pass(45);
    expect(asked, "nothing in the first 45 seconds").toBe(atFirst);
    await pass(45);
    expect(asked, "one question in a minute and a half").toBe(atFirst + 1);

    // The turn ends: the file that the agent changed shows long before the next minute.
    const changes = page.getByRole("tablist", { name: "What the list shows" }).getByRole("tab", { name: /^Changes/ });
    await changes.click();
    await expect.poll(() => asked, "a click asks").toBe(atFirst + 2);
    files = [{ path: "totals.js", letter: "M", staged: false, unstaged: true, added: 1, removed: 0, staged_counts: null, unstaged_counts: { added: 1, removed: 0 } }];
    Object.assign(session, { status: "idle", updatedAt: Date.now() });
    await pass(15);
    await expect(page.locator(".ps-ws-git-list > .ps-ws-git-row").filter({ hasText: "totals.js" })).toBeVisible();
    expect(asked).toBe(atFirst + 3);
}

/** Git of a sandbox can take a while. When the person picks another folder or comparison meanwhile, that one is asked and shown. */
async function followTheFolder({ page, isMobile }) {
    const repo = ".sandbox/aks/cart", session = { toolsSandbox: { kind: "dedicated", profileId: "linux", computeState: "running" } };
    const asked = [], waiting = [];
    const changed = (path) => [{ path, letter: "M", staged: false, unstaged: true, added: 1, removed: 0, staged_counts: null, unstaged_counts: { added: 1, removed: 0 } }];
    let isSlow = () => false, files = [];
    await page.route(/\/api\/v1\/(management\/)?sessions(\/[^/]+)?(\?.*)?$/, async (route) => {
        const response = await route.fetch(), body = await response.json();
        for (const one of [body.result, ...(body.result?.sessions ?? [])]) if (one?.sessionId === sessionId) Object.assign(one, session);
        return route.fulfill({ response, json: body });
    });
    const { row, open } = await openHome({ page, isMobile, more: [{ id: "site", name: "site", role: "extra", root: "git", folder: "site", available: true, readOnly: false }], git: async (call) => {
        if (call.what === "repos") return call.folder === "site" ? { top: true, repos: [], truncated: false } : { top: false, repos: [repo], truncated: false };
        if (call.what === "status") asked.push(call.folder);
        const now = call.folder === "site" ? files : [];
        if (isSlow(call)) await new Promise((resolve) => waiting.push(resolve));
        if (call.since) return { repo: true, branch: "new-menu", head: "a".repeat(40), upstream: null, ahead: 0, behind: 0, since: { sha: "b".repeat(40), label: "main" }, files: changed("since-main.js"), state: null, stash: null };
        return { repo: true, branch: call.folder === "site" ? "new-menu" : "fix-totals", head: "a".repeat(40), upstream: null, ahead: 0, behind: 0, since: null, files: now, state: null, stash: null };
    } });
    const comeBack = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))), branch = page.locator(".ps-ws-branch");
    await open(".sandbox", ".sandbox/aks");
    await row(repo).click();
    await expect(branch).toContainText("fix-totals");

    isSlow = (call) => call.folder === "working";
    await comeBack();
    await expect.poll(() => waiting.length, "a check of the first folder runs").toBe(1);
    await page.locator(".ps-ws-pane").getByRole("tab", { name: /site/ }).click();
    await expect(branch).toContainText("new-menu");
    files = changed("menu.js");
    await comeBack();
    asked.length = 0;
    waiting.forEach((resolve) => resolve());
    await expect.poll(() => asked, "the check that waited asks the folder that is shown").toEqual(["site"]);
    await expect(branch).toContainText("new-menu");
    await page.getByRole("tablist", { name: "What the list shows" }).getByRole("tab", { name: /^Changes/ }).click();
    const listed = (name) => page.locator(".ps-ws-git-list > .ps-ws-git-row").filter({ hasText: name });
    await expect(listed("menu.js")).toBeVisible();
    expect(asked.filter((folder) => folder === "working")).toEqual([]);

    // The person picks the main branch, and then the last commit again. The first answer about the last commit comes after all others.
    // Before that, the check of the click above must end: with a second check in the queue, the list would correct itself.
    await page.waitForTimeout(500);
    waiting.length = 0;
    isSlow = (call) => call.what === "status" && !call.since;
    await comeBack();
    await expect.poll(() => waiting.length, "a check against the last commit runs").toBe(1);
    isSlow = () => false;
    const since = page.getByRole("combobox", { name: "Show changes since" });
    await since.selectOption("main");
    await expect(listed("since-main.js")).toBeVisible();
    files = changed("footer.js");
    await since.selectOption("");
    await expect(listed("footer.js")).toBeVisible();
    waiting.forEach((resolve) => resolve());
    await page.waitForTimeout(500);
    await expect(listed("footer.js")).toBeVisible();
    await expect(listed("menu.js")).toHaveCount(0);
}

/** Two checkouts left two stashes. Each Git answer takes 3 seconds. A click puts back the newest one, and no second click takes the older one. */
async function putBackOnce({ page, isMobile }) {
    const repo = ".sandbox/aks/cart", stashes = ["newest.js", "older.js"], tree = [];
    let isSlow = false, restores = 0;
    // The buttons are for an idle session.
    await page.route(/\/api\/v1\/(management\/)?sessions(\/[^/]+)?(\?.*)?$/, async (route) => {
        const response = await route.fetch(), body = await response.json();
        for (const one of [body.result, ...(body.result?.sessions ?? [])]) if (one?.sessionId === sessionId) Object.assign(one, { status: "idle", updatedAt: Date.now(), toolsSandbox: { kind: "dedicated", profileId: "linux", computeState: "running" } });
        return route.fulfill({ response, json: body });
    });
    const { row, open } = await openHome({ page, isMobile, git: async (call) => {
        if (call.what === "repos") return { top: false, repos: [repo], truncated: false };
        const now = { files: tree.map((path) => ({ path, letter: "M", staged: false, unstaged: true, added: 1, removed: 0, staged_counts: null, unstaged_counts: { added: 1, removed: 0 } })), stash: stashes.length ? { ref: "stash@{0}", message: stashes[0] } : null };
        if (isSlow) await new Promise((resolve) => setTimeout(resolve, 3_000));
        if (call.what === "restore") { restores += 1; tree.push(stashes.shift()); return { repo: true, available: true, done: true, message: "" }; }
        return { repo: true, branch: "fix-totals", head: "a".repeat(40), upstream: null, ahead: 0, behind: 0, since: null, state: null, ...now };
    } });
    await open(".sandbox", ".sandbox/aks");
    await row(repo).click();
    await page.getByRole("tablist", { name: "What the list shows" }).getByRole("tab", { name: /^Changes/ }).click();
    const back = page.getByRole("button", { name: "Put them back" }), listed = (name) => page.locator(".ps-ws-git-list > .ps-ws-git-row").filter({ hasText: name });
    await expect(back).toBeEnabled({ timeout: 15_000 });
    isSlow = true;
    await back.click();
    await expect(back, "off while git works").toBeDisabled();
    await expect(page.getByText("Your stashed changes are back").first()).toBeVisible();
    await expect(back, "off until the list is new").toBeDisabled();
    await expect(listed("newest.js")).toBeVisible();
    expect(restores).toBe(1);
    // The older stash is offered now, and the person can choose it.
    await expect(back).toBeEnabled();
    await expect(listed("older.js")).toHaveCount(0);
}

/** "Put them back" in one repository, and in another one before the first is done. The first keeps its button off until its own list is new. */
async function putBackInTwo({ page, isMobile }) {
    const [one, two] = [".sandbox/aks/cart", ".sandbox/aks/shop"], has = { [one]: ["first.js"], [two]: ["second.js"] }, restores = [];
    let finishFirst, isStatusHeld = false, giveStatus;
    const first = new Promise((resolve) => { finishFirst = resolve; }), status = new Promise((resolve) => { giveStatus = resolve; });
    await page.route(/\/api\/v1\/(management\/)?sessions(\/[^/]+)?(\?.*)?$/, async (route) => {
        const response = await route.fetch(), body = await response.json();
        for (const it of [body.result, ...(body.result?.sessions ?? [])]) if (it?.sessionId === sessionId) Object.assign(it, { status: "idle", updatedAt: Date.now(), toolsSandbox: { kind: "dedicated", profileId: "linux", computeState: "running" } });
        return route.fulfill({ response, json: body });
    });
    const { row, open } = await openHome({ page, isMobile, git: async (call) => {
        if (call.what === "repos") return { top: false, repos: [one, two], truncated: false };
        if (call.what === "restore") { restores.push(call.repo); if (call.repo === one) await first; return { repo: true, available: true, done: true, message: "" }; }
        if (isStatusHeld && call.repo === one) await status;
        return { repo: true, branch: call.repo === two ? "new-menu" : "fix-totals", head: "a".repeat(40), upstream: null, ahead: 0, behind: 0, since: null, state: null, files: [], stash: { ref: "stash@{0}", message: has[call.repo]?.[0] } };
    } });
    await open(".sandbox", ".sandbox/aks");
    await row(one).click();
    await page.getByRole("tablist", { name: "What the list shows" }).getByRole("tab", { name: /^Changes/ }).click();
    const back = page.getByRole("button", { name: "Put them back" }), picker = page.getByRole("combobox", { name: "Repository" });
    await expect(back).toBeEnabled({ timeout: 15_000 });
    await back.click();
    await expect(back).toBeDisabled();
    await picker.selectOption(two);
    await expect(back, "the other repository has its own button").toBeEnabled();
    await back.click();
    await expect.poll(() => restores).toEqual([one, two]);
    await expect(back, "on again when its list is new").toBeEnabled();
    await picker.selectOption(one);
    await expect(page.locator(".ps-ws-toolbar .ps-ws-branch")).toContainText("fix-totals");
    await expect(back, "Git still works in the first").toBeDisabled();
    isStatusHeld = true;
    finishFirst();
    await expect(page.getByText("Your stashed changes are back").last()).toBeVisible();
    await expect(back, "off until its own list is new").toBeDisabled();
    giveStatus();
    await expect(back).toBeEnabled();
    expect(restores).toEqual([one, two]);
}

const TESTS = [["\"Put them back\" in two repositories: each keeps its button off until its own list is new", putBackInTwo], ["\"Put them back\" is off until the list shows what came back", putBackOnce], ["a late answer of Git never replaces what the person picked meanwhile", followTheFolder], ["the timer asks Git of a sandbox once a minute, and the end of a turn shows at once", askGitSparingly], ["Git of a repository in the sandbox's folder shows its branch", showGitOfTheSandbox], ["a move that the server refuses says why, and the rows stay", sayWhatStays], ["Git off says why", sayWhyGitIsOff], ["the person changes everything in home, and sees where the agent writes", changeHome], ["the folder that the sandbox has mounted keeps its name and place", keepMounted]];
for (const [title, run] of TESTS) test(title, run);
test.describe("phone", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    for (const [title, run] of TESTS) test(title, run);
});
