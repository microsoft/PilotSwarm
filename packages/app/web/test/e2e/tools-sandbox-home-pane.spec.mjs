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

async function openHome({ page, isMobile, git = null }) {
    const home = homeOfAna();
    await page.route("**/api/portal-config", (route) => route.fulfill({ json: { ok: true, portal: { branding: { title: "PilotSwarm", pageTitle: "PilotSwarm" }, workspaceFiles: true } } }));
    await page.route(`**/management/sessions/${sessionId}/workspace/folders`, (route) => route.fulfill({ json: { ok: true, result: { enabled: true, git: Boolean(git), maxBytes: 1_000_000, folders: [
        { id: "working", name: "home", role: "working", home: true, root: "home", folder: "users/ana", available: true, readOnly: true, writableSubfolder: ".sandbox/aks" },
    ] } } }));
    await page.route(`**/management/sessions/${sessionId}/workspace/files`, (route) => {
        const { call } = route.request().postDataJSON();
        if (call.op !== "git") return route.fulfill(home.answer(call));
        const result = git?.(call) ?? {};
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

const TESTS = [["Git of a repository in the sandbox's folder shows its branch", showGitOfTheSandbox], ["a move that the server refuses says why, and the rows stay", sayWhatStays], ["Git off says why", sayWhyGitIsOff], ["the person changes everything in home, and sees where the agent writes", changeHome], ["the folder that the sandbox has mounted keeps its name and place", keepMounted]];
for (const [title, run] of TESTS) test(title, run);
test.describe("phone", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    for (const [title, run] of TESTS) test(title, run);
});
