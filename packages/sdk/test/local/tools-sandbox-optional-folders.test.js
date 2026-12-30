/**
 * Folders with `required: false` in a session with a sandbox: a turn never waits for one, the agent and the portal hear which one
 * is missing, and the next start of the sandbox has it again. Real sessions: worker, portal runtime and Copilot CLI on
 * PostgreSQL 16, with the model scripted and real commands.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 240_000 };
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const MISSING = (name) => new RegExp(`Extra folder ..${name}.. .*is not available this turn`);

/** Each turn runs one command and asks for its folders. The answer holds both. "BG" leaves a command behind, and reads until it has written. */
let kept = [];
function respond(_request, position) {
    if (position.step === 0 && position.lastUserText.startsWith("BG")) {
        return { tools: [{ name: "bash", args: { command: "echo ran; sleep 600", description: "work", mode: "async", shellId: "job", initial_wait: 1 } }, { name: "get_session_workspace", args: {} }] };
    }
    if (position.step === 0) return { tools: [{ name: "bash", args: { command: "echo ran", description: "work" } }, { name: "get_session_workspace", args: {} }] };
    if (!position.lastUserText.startsWith("BG")) return { content: JSON.stringify(position.toolResults) };
    kept = [...(position.step === 1 ? [] : kept), ...position.toolResults];
    if (position.step < 20 && !kept.some((text) => /(?:^|\\n|[^a-z])ran(?![a-z])/.test(text))) return { tools: [{ name: "read_bash", args: { shellId: "job", delay: 1 } }] };
    return { content: JSON.stringify(kept) };
}

async function withStack(body) {
    const prompts = [];
    // `noRefs`: a root that the Worker reaches, while the service that gives folders to sandboxes does not. The providers keep `fetch` from their start.
    const service = { noRefs: null };
    const { fetch } = globalThis;
    globalThis.fetch = async (url, init) => (service.noRefs && String(url).includes("/v1/refs/mint") && String(init?.body).includes(`"${service.noRefs}"`)
        ? new Response(JSON.stringify({ ok: false, code: "WORKSPACE_UNAVAILABLE", message: "the service is away" }), { status: 503, headers: { "content-type": "application/json" } })
        : fetch(url, init));
    const stack = await startScenarioStack(getEnv(), { respond: (request, position) => {
        if (request.tools?.length) prompts.push(JSON.stringify(request.messages));
        return respond(request, position);
    } });
    const { mgmt, client } = stack.portal.transport;
    const x = {
        stack, mgmt, client, service,
        folder: (name) => { const dir = path.join(stack.sharedRoot, name); fs.mkdirSync(dir, { recursive: true }); return dir; },
        open: async (extra = {}) => (await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: DEDICATED, ...extra })).sessionId,
        /** Sends a message. Gives the folders that the agent was told, the last prompt, and the folders that the pod was asked with. */
        turn: async (sessionId, prompt = "Work.") => {
            const after = Math.max(0, ...(await mgmt.getSessionEvents(sessionId, 0, 500)).map((event) => Number(event.seq)));
            const first = prompts.length;
            await stack.call("sendMessage", { sessionId, prompt });
            const result = await stack.waitForTurn(sessionId, after, 60_000);
            expect(result.content, JSON.stringify(result)).toContain("ran");
            const told = JSON.parse(result.content).map((text) => { try { return JSON.parse(text); } catch { return null; } }).find((one) => one && "workspace" in one);
            expect(told, result.content).toBeTruthy();
            return {
                /** Where the command ran. */
                ranIn: /"cwd\\*":\\*"([^"\\]*)/.exec(result.content)?.[1],
                prompt: prompts[first], told, extra: Object.fromEntries([...(told.extra ?? []), ...(told.defaults?.extra ?? [])].map((one) => [one.name, one.status])),
                mounted: stack.provider.observedAcquires.findLast((one) => one.sessionId === sessionId).folders,
            };
        },
        /** What the Workspace tab shows: the names of the folders that can be opened, and of those that are missing. */
        tab: async (sessionId) => {
            const { folders } = await stack.call("listSessionWorkspaceFolders", { sessionId });
            return { open: folders.filter((one) => one.available).map((one) => one.name).sort(), missing: folders.filter((one) => one.missing).map((one) => one.name).sort() };
        },
        pods: (sandboxId) => new Set(stack.provider.observedAcquires.filter((one) => one.sandboxId === sandboxId).map((one) => one.allocationId)).size,
        /** `root` cannot be reached, as when its server is down. */
        down: (root) => fs.rmSync(path.join(root, MARKER_FILE)),
        up: (root) => fs.writeFileSync(path.join(root, MARKER_FILE), "ok\n"),
    };
    try { await body(x); } finally { await stack.stop(); globalThis.fetch = fetch; }
}

describe("A Shared sandbox and its optional folders", () => {
    const team = async (x, folder) => {
        const made = await x.stack.call("createToolsSandbox", {
            name: `box-${randomUUID().slice(0, 6)}`, profileId: "proc-runtime24", idempotencyKey: randomUUID(),
            workspace: { root: "git", folder: "app", extra: { notes: { root: "shared", folder, required: false } } },
        });
        const sandboxId = made.sandboxId ?? made.sandbox.sandboxId;
        const join = () => x.open({ toolsSandbox: { kind: "shared", sandboxId } });
        return { sandboxId, join };
    };

    it("one that was away at its creation comes back while the pod runs: work goes on, everybody hears that it is missing, and the next start has it", TIMEOUT, () => withStack(async (x) => {
        const { sandboxId, join } = await team(x, "later");
        const a = await join();
        const first = await x.turn(a);
        expect([first.mounted.includes("notes"), first.extra.notes]).toEqual([false, "unavailable"]);
        expect(first.prompt).toMatch(MISSING("notes"));

        fs.writeFileSync(path.join(x.folder("later"), "note.txt"), "back\n");
        const b = await join();
        for (const sessionId of [a, b]) {
            const now = await x.turn(sessionId);
            expect([now.mounted.includes("notes"), now.extra.notes]).toEqual([false, "unavailable"]);
            expect(now.prompt).toMatch(MISSING("notes"));
            expect((await x.tab(sessionId)).missing).toContain("notes");
        }
        expect(x.pods(sandboxId), "the pod did not start again").toBe(1);

        await x.stack.call("restartToolsSandbox", { sessionId: a });
        await expect.poll(async () => (await x.tab(b)).open, { timeout: 20_000 }).toContain("notes");
        const after = await x.turn(b);
        expect([after.mounted.includes("notes"), after.extra.notes]).toEqual([true, "attached"]);
        expect(x.pods(sandboxId)).toBe(2);
    }));

    it("one goes away while the pod runs: work goes on in the same pod, and the agent hears it", TIMEOUT, () => withStack(async (x) => {
        const notes = x.folder("now");
        const { sandboxId, join } = await team(x, "now");
        const a = await join();
        expect((await x.turn(a)).extra.notes).toBe("attached");
        fs.rmSync(notes, { recursive: true });
        const now = await x.turn(a);
        expect([now.mounted.includes("notes"), now.extra.notes]).toEqual([true, "unavailable"]);
        expect(now.prompt).toMatch(MISSING("notes"));
        x.folder("now");
        expect((await x.turn(a)).extra.notes).toBe("attached");
        expect(x.pods(sandboxId)).toBe(1);
    }));
});

describe("A Shared sandbox that has only the optional home", () => {
    it("goes on when the home goes away and comes back, says so, and has it at the next start", TIMEOUT, () => withStack(async (x) => {
        const made = await x.stack.call("createToolsSandbox", { name: "home-box", profileId: "proc-runtime24", idempotencyKey: randomUUID() });
        const sandboxId = made.sandboxId ?? made.sandbox.sandboxId;
        const join = () => x.open({ toolsSandbox: { kind: "shared", sandboxId } });
        const [a, b] = [await join(), await join()];

        x.down(x.stack.homeRoot);
        const first = await x.turn(a);
        expect(first.ranIn).toContain("no-folder");
        expect(first.prompt).toContain("runs in an empty folder of the session's sandbox");
        expect(first.told.defaults.workingFolder.status).toBe("unavailable");
        expect((await x.tab(a)).missing).toEqual(["home", "shared"]);

        x.up(x.stack.homeRoot);
        const back = await x.turn(b);
        expect(back.ranIn, "a Shared pod waits for its next start").toContain("no-folder");
        expect(back.prompt).toContain("has it after its next start");
        expect(await x.tab(b), "the tab shows what the pod has").toEqual({ open: [], missing: ["home", "shared"] });
        expect(x.pods(sandboxId)).toBe(1);

        await x.stack.call("restartToolsSandbox", { sessionId: a });
        expect((await x.turn(b)).ranIn).toContain(x.stack.homeRoot);
        expect(await x.tab(b)).toEqual({ open: ["home", "shared"], missing: [] });
        x.down(x.stack.homeRoot);
        const away = await x.turn(a);
        expect(away.ranIn, "the pod has it since its start").toContain(x.stack.homeRoot);
        expect(away.prompt).toContain("sandbox has it since its start");
        expect(x.pods(sandboxId)).toBe(2);
    }));
});

describe("A Dedicated sandbox and its optional folders", () => {
    it("the home as an extra folder is away: the turn runs, and the agent hears it", TIMEOUT, () => withStack(async (x) => {
        x.folder("project");
        x.down(x.stack.homeRoot);
        const id = await x.open({ workspace: { root: "shared", folder: "project" } });
        const now = await x.turn(id);
        expect([now.mounted.includes("home"), now.extra.home]).toEqual([false, "unavailable"]);
        expect(now.prompt).toMatch(MISSING("home"));
        expect((await x.tab(id)).missing).toContain("home");
        x.up(x.stack.homeRoot);
        expect((await x.turn(id)).extra.home).toBe("attached");
    }));

    it("the home as the only folder is away: the turn runs in an empty folder of the sandbox and says so, and has the home when it is back", TIMEOUT, () => withStack(async (x) => {
        x.down(x.stack.homeRoot);
        const id = await x.open();
        const now = await x.turn(id);
        expect(now.mounted).toEqual([]);
        expect(now.prompt).toContain("Your own folder");
        expect(now.prompt).toContain("runs in an empty folder of the session's sandbox");
        expect(now.prompt).not.toContain("on this worker");
        expect(now.told.defaults.workingFolder).toMatchObject({ status: "unavailable", path: null });
        expect(await x.tab(id)).toEqual({ open: [], missing: ["home", "shared"] });
        x.up(x.stack.homeRoot);
        const back = await x.turn(id);
        expect(back.mounted).toContain("home");
        const notes = ({ prompt }) => prompt.split("runs in an empty folder").length - 1;
        expect(notes(back), "no new note; the first one stays in the conversation").toBe(notes(now));
    }));

    it("the home as the only folder comes back, and goes away, while a command runs in the background: no command is refused, and the pod stays", TIMEOUT, () => withStack(async (x) => {
        const allocations = (sessionId) => new Set(x.stack.provider.observedAcquires.filter((one) => one.sessionId === sessionId).map((one) => one.allocationId)).size;
        x.down(x.stack.homeRoot);
        const without = await x.open();
        await x.turn(without, "BG");
        x.up(x.stack.homeRoot);
        const back = await x.turn(without);
        expect(back.ranIn).toContain("no-folder");
        expect([back.told.defaults.workingFolder.status, allocations(without)]).toEqual(["unavailable", 1]);
        expect(back.prompt).toContain("has it after its next start");
        expect(await x.tab(without)).toEqual({ open: [], missing: ["home", "shared"] });
        x.down(x.stack.sharedRoot);
        await new Promise((done) => setTimeout(done, 5_100)); // the portal keeps a description for 5 seconds
        expect(await x.tab(without), "one is back and one is away: the pod has neither").toEqual({ open: [], missing: ["home", "shared"] });
        x.up(x.stack.sharedRoot);

        const having = await x.open();
        await x.turn(having, "BG");
        x.down(x.stack.homeRoot);
        const away = await x.turn(having);
        expect(away.ranIn).toContain(x.stack.homeRoot);
        expect([away.told.defaults.workingFolder.status, allocations(having)]).toEqual(["unavailable", 1]);
        expect(away.prompt).toContain("sandbox has it since its start");
    }));

    it("a session leaves its folder for the home while the home is away: no command runs in the old folder", TIMEOUT, () => withStack(async (x) => {
        x.folder("project");
        const id = await x.open({ workspace: { root: "shared", folder: "project" } });
        expect((await x.turn(id)).mounted).toContain("work");
        const { revision } = await x.stack.call("getSessionWorkspace", { sessionId: id });
        await x.stack.call("setSessionWorkspace", { sessionId: id, expectedRevision: revision, workspace: null });
        x.down(x.stack.homeRoot);
        const now = await x.turn(id);
        expect([now.mounted, now.told.workspace, now.told.defaults.workingFolder.status]).toEqual([[], null, "unavailable"]);
        expect(now.ranIn).toContain("no-folder");
        expect(now.prompt).toContain("runs in an empty folder of the session's sandbox");
    }));

    it("only the sandbox cannot get a folder: the agent is not sent to a folder of the Worker", TIMEOUT, () => withStack(async (x) => {
        for (const [root, mounted] of [["shared", ["home"]], ["home", []]]) {
            const id = await x.open();
            x.service.noRefs = root;
            const now = await x.turn(id);
            expect(now.mounted, root).toEqual(mounted);
            if (root === "shared") {
                expect(now.extra.shared).toBe("unavailable");
                expect(now.prompt).toMatch(MISSING("shared"));
            } else expect(now.prompt).toContain("runs in an empty folder of the session's sandbox");
            expect(now.prompt, "no folder of the Worker is offered").not.toContain(root === "shared" ? x.stack.sharedRoot : x.stack.homeRoot);
        }
    }));

    it("only the sandbox cannot get the home any more: the pod goes on with it, and the agent hears it", TIMEOUT, () => withStack(async (x) => {
        const id = await x.open();
        expect((await x.turn(id)).ranIn).toContain(x.stack.homeRoot);
        x.service.noRefs = "home";
        const now = await x.turn(id);
        expect(now.ranIn).toContain(x.stack.homeRoot);
        expect(now.prompt).toContain("sandbox has it since its start");
        expect(now.told.defaults.workingFolder.status).toBe("unavailable");
    }));

    it("a folder comes back while the portal writes in the sandbox: the agent hears of it when the pod has it, and not before", TIMEOUT, () => withStack(async (x) => {
        x.folder("project");
        const id = await x.open({ workspace: { root: "shared", folder: "project", extra: { notes: { root: "shared", folder: "later", required: false } } } });
        expect((await x.turn(id)).extra.notes).toBe("unavailable");
        x.folder("later");
        const catalog = x.mgmt._catalog;
        const { sandboxId, lifetimeId } = await catalog.requireSessionSandboxBinding(id);
        const write = { checkoutRefs: ["chk-other"], sandboxId, sessionId: id, lifetimeId, role: "control", holderId: "portal", callId: "save-1" };
        await catalog.reserveCheckoutWriterLeases(write);
        const during = await x.turn(id);
        expect([during.mounted.includes("notes"), during.extra.notes, x.pods(sandboxId)]).toEqual([false, "unavailable", 1]);
        await catalog.releaseCheckoutWriterLeasesForMember(sandboxId, lifetimeId);
        const after = await x.turn(id);
        expect([after.mounted.includes("notes"), after.extra.notes, x.pods(sandboxId)]).toEqual([true, "attached", 2]);
    }));

    it("at the end of the session, after its pod is gone, the clone is given back", TIMEOUT, () => withStack(async (x) => {
        const sessionId = randomUUID();
        const clone = await x.stack.createRepoClone(sessionId);
        const given = [];
        const { releaseSandbox } = x.stack.workspaceProvider;
        x.stack.workspaceProvider.releaseSandbox = async (req) => {
            const result = await releaseSandbox(req);
            given.push({ lifetime: req.lifetime, ok: result.ok, stops: x.stack.provider.observedStops.filter((one) => one.sandboxId === req.sandboxId).length });
            return result;
        };
        const owner = x.stack.auth.principal;
        await x.client.createSession({ sessionId, model: FIXTURE_QUALIFIED_MODEL, owner, toolsSandbox: DEDICATED, workspace: { schema: 1, ...clone.workspace } });
        expect((await x.turn(sessionId)).mounted).toContain("work");
        // Its last pod has only the home. The clone of the earlier one is given back too.
        const { revision } = await x.stack.call("getSessionWorkspace", { sessionId });
        await x.stack.call("setSessionWorkspace", { sessionId, expectedRevision: revision, workspace: null });
        expect((await x.turn(sessionId)).mounted).not.toContain("work");
        expect(given).toEqual([]);
        await x.stack.call("deleteSession", { sessionId });
        // Nobody holds the home, so there is one to give back.
        await expect.poll(() => given.length, { timeout: 30_000 }).toBe(1);
        expect(given.every((one) => one.lifetime === "dedicated" && one.stops === 2), JSON.stringify(given)).toBe(true);
        const removed = await fetch(new URL("/v1/clones", x.stack.serviceUrl), {
            method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ rootSessionId: sessionId, repo: "app" }),
        });
        expect(removed.status, await removed.text()).toBe(200);
    }));
});
