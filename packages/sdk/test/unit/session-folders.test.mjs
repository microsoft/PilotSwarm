/** The rules of src/session-folders.ts: which folders a session has, and what happens when one of them is missing. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { attachSessionFolders, foldersOfSession } from "../../dist/session-folders.js";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-folders-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
for (const folder of ["git/app", "git/box", "home/ana/project", "logs"]) fs.mkdirSync(path.join(base, folder), { recursive: true });

const APP = { schema: 1, root: "git", folder: "app" };
const HOME = { name: "home", root: "home", folder: "ana" };
const down = { ok: false, code: "WORKSPACE_ATTACH_FAILED", message: "the file server is down" };

/** Opens a session on the `place` "null" (the Worker), "dedicated" or "shared". `steps` is what it asked, in order. */
async function open(place, { workspace, saved, defaults = { home: HOME, extra: { logs: { root: "logs" } } }, missing = [], pinned = { root: "git", folder: "box" } } = {}) {
    const steps = [];
    const provider = {
        listRoots: async () => ["git", "home", "logs"].map((name) => ({ name, path: path.join(base, name) })),
        defaultFolders: async ({ target }) => {
            if (target || place === "null") steps.push("default folders?");
            if (defaults instanceof Error) throw defaults;
            return defaults;
        },
        ensureAttached: async ({ workspace: { root, folder = "" } }) => {
            steps.push(`attach ${path.posix.join(root, folder)}`);
            return missing.includes(path.posix.join(root, folder)) ? down : { ok: true, path: path.join(base, root, folder) };
        },
        retainForSandbox() {}, releaseSandbox() {},
        describeForSandbox: async () => ({
            ok: true, folderSpecs: [{ name: "work", ...pinned, required: true, isWorking: true }],
            workspace: { workspaceRef: "ref", revision: "1", workingDirectory: { folder: "work", relativePath: "" },
                folders: [{ name: "work", sourceRef: "s", checkoutRef: "c", readOnly: false, required: true }] },
        }),
    };
    const row = { rootSessionId: "root", owner: { provider: "dev", subject: "ana" }, isSystem: false, toolsSandboxKind: place };
    const sandbox = { sandboxId: "box", workspaceRef: "ref", providerId: "p", profileId: "linux", profileRevision: "1", profileSnapshot: null };
    const folders = await foldersOfSession({ sessionId: "s", row, workspace, saved, provider, trace() {},
        sandboxOf: async () => { steps.push("which sandbox?"); return { binding: {}, sandbox }; } });
    const attached = folders.workspace ? await attachSessionFolders(folders, { provider, sessionId: "s", row, revision: 1, workerNodeId: "w", turnIndex: 0, onAttach() {} }) : null;
    return { steps, attached };
}
const names = ({ attached }) => [attached.attach, ...(attached.attach.extras ?? [])].map((folder) => path.relative(base, folder.path).replaceAll(path.sep, "/"));

test("a session asks for the default folders, then attaches its working folder, then the extra folders", async () => {
    assert.deepEqual((await open("null", { workspace: APP })).steps, ["default folders?", "attach git/app", "attach home/ana", "attach logs"]);
    assert.deepEqual((await open("dedicated", { workspace: APP })).steps, ["which sandbox?", "default folders?", "attach git/app", "attach home/ana", "attach logs"]);
});

test("saved default folders are used, and nobody asks again", async () => {
    const one = await open("dedicated", { saved: { workingFolder: HOME, extra: [] } });
    assert.deepEqual(one.steps, ["attach home/ana"]);
});

test("a Shared sandbox has its own folders, never the default ones", async () => {
    const one = await open("shared");
    assert.deepEqual([one.steps, names(one)], [["which sandbox?", "attach git/box"], ["git/box"]]);
    const home = await open("shared", { pinned: { root: "home", folder: "ana", home: true } });
    assert.deepEqual([names(home), home.attached.attach.homeIsWorkingFolder], [["home/ana"], true]);
});

test("the home is optional only when no other default folder is required, in a sandbox", async () => {
    const team = { home: HOME, extra: { logs: { root: "logs", required: true } } };
    for (const [place, defaults, goesOn] of [["dedicated", undefined, true], ["dedicated", team, false], ["null", team, true]]) {
        const { attached } = await open(place, { ...(defaults ? { defaults } : {}), missing: ["home/ana"] });
        assert.deepEqual([attached.ok, attached.never ?? false], [goesOn, false], `${place} ${goesOn}`);
    }
});

test("a session without any folder attaches nothing", async () => {
    for (const place of ["null", "dedicated"]) assert.deepEqual(await open(place, { saved: null }), { steps: [], attached: null });
});

test("a required folder that is missing now holds the session; a folder that a rule forbids is refused before any attach", async () => {
    const now = await open("dedicated", { workspace: APP, saved: null, missing: ["git/app"] });
    assert.deepEqual([now.attached.ok, now.attached.never, now.attached.message], [false, false, "the file server is down"]);
    const extra = await open("null", { workspace: { ...APP, extra: { data: { root: "logs" } } }, saved: null, missing: ["logs"] });
    assert.deepEqual([extra.attached.ok, extra.attached.never, extra.attached.extra], [false, false, "data"]);
    const never = await open("dedicated", { workspace: { schema: 1, root: "home", folder: "ana/project" }, saved: null });
    assert.deepEqual([never.steps, never.attached.ok, never.attached.never, never.attached.code], [[], false, true, "WORKSPACE_FORBIDDEN"]);
});

test("an optional folder that is missing is left out, and the session opens", async () => {
    const extra = await open("null", { workspace: APP, missing: ["logs"] });
    assert.deepEqual([names(extra), extra.attached.attach.extrasUnavailable.map(({ name }) => name)], [["git/app", "home/ana"], ["logs"]]);
    const home = await open("null", { missing: ["home/ana"] });
    assert.deepEqual([home.attached.ok, home.attached.attach, home.attached.missingHome.message], [true, undefined, "the file server is down"]);
});

test("if nobody can say which default folders there are, a sandbox waits, and a session on the Worker goes on without them", async () => {
    const defaults = new Error("no answer");
    await assert.rejects(open("dedicated", { workspace: APP, defaults }), { code: "WORKSPACE_UNAVAILABLE", retryable: true });
    assert.deepEqual(names(await open("null", { workspace: APP, defaults })), ["git/app"]);
});
