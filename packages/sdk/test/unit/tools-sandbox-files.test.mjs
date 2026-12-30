/** The own folders of a sandbox in the Workspace tab: the rules that are the same for each provider. */
import test from "node:test";
import assert from "node:assert/strict";
import { ToolsSandboxManagementService, ToolsSandboxProviderRegistry, canonicalToolsSandboxOwnerId, validateToolsSandboxProfile } from "../../dist/index.js";
import { SandboxFolderReader } from "../../dist/tools-sandbox-files.js";
import { SANDBOX_LOOK_OP, acquireFileCallSlot } from "../../dist/workspace-files.js";

const binding = { sandboxId: "box", allocationId: "start-1", providerId: "p", profileId: "one", profileRevision: "1", ownerId: "test:ana", lifetime: "dedicated" };
const folder = { name: "work", path: "/work" };
const code = (value) => ({ code: `WORKSPACE_FILES_${value}` });
/** `files`: what each call answers. `asked`: what the provider heard. */
function reader(files, limits) {
    const asked = [];
    const all = Object.fromEntries(Object.entries({ list: () => ({ entries: [] }), stat: () => ({ problem: "not_found" }), read: () => ({ problem: "not_found" }), ...files })
        .map(([name, answer]) => [name, async (at) => { asked.push([name, at.path, at]); return await answer(at); }]));
    return { asked, look: new SandboxFolderReader({ files: all, binding, folder }, limits) };
}

test("a list has folders first, no name that could be a path, and an end", async () => {
    const entry = (name, kind = "file", size = 3) => ({ name, kind, size, modifiedAt: 5_000 });
    const { look, asked } = reader({ list: () => ({ entries: [entry("b.txt"), entry("../up"), entry(""), entry("a10"), entry("a2"), entry("src", "folder"), entry("l", "link"), { name: "odd", kind: "socket", size: -1, modifiedAt: "x" }, null] }) }, { maxEntries: 5 });
    const answer = await look.call({ op: "list", path: "app/./x/" });
    assert.deepEqual(answer.entries.map(({ name, kind }) => [name, kind]), [["src", "dir"], ["a2", "file"], ["a10", "file"], ["b.txt", "file"], ["l", "link"]]);
    assert.deepEqual([answer.truncated, answer.readOnly, answer.entries[1]], [true, true, { name: "a2", kind: "file", size: 3, mtimeMs: 5_000, readOnly: true }]);
    assert.equal(asked[0][1], "app/x");
    assert.deepEqual([asked[0][2].binding, asked[0][2].folder, asked[0][2].signal instanceof AbortSignal], [binding, folder, true]);
});

test("a path that leads out never reaches the provider, and nothing can be changed", async () => {
    const { look, asked } = reader({});
    for (const path of ["..", "a/../../etc", "/etc/passwd", "a\0b"]) for (const op of ["list", "stat", "read"]) await assert.rejects(look.call({ op, path }), { name: "Error" }, `${op} ${path}`);
    for (const op of ["write", "mkdir", "move", "delete", "anything"]) await assert.rejects(look.call({ op, path: "a" }), code("READ_ONLY"));
    for (const op of ["zip", "find"]) await assert.rejects(look.call({ op, path: "a" }), code("DISABLED"));
    assert.deepEqual(asked, []);
});

test("a file comes with its bytes, and its tag is that of a look at it", async () => {
    const bytes = Buffer.from([0, 255, 10]);
    const { look, asked } = reader({ read: () => ({ bytes, modifiedAt: 7_000 }), stat: () => ({ kind: "file", size: 3, modifiedAt: 7_000 }) }, { maxBytes: 10 });
    const file = await look.call({ op: "read", path: "f" });
    assert.deepEqual([Buffer.from(file.contentBase64, "base64"), file.size, file.mtimeMs, file.readOnly], [bytes, 3, 7_000, true]);
    assert.equal(asked[0][2].maxBytes, 10);
    assert.equal((await look.call({ op: "stat", path: "f" })).etag, file.etag);
    const large = reader({ read: () => ({ bytes: new Uint8Array(11), modifiedAt: 1 }) }, { maxBytes: 10 });
    await assert.rejects(large.look.call({ op: "read", path: "f" }), code("TOO_LARGE"));
    await assert.rejects(large.look.call({ op: "read", path: "" }), code("NOT_A_FILE"));
});

test("each problem of a provider has its error, also one that is not known", async () => {
    for (const [problem, name] of [["not_found", "NOT_FOUND"], ["not_a_file", "NOT_A_FILE"], ["not_a_folder", "NOT_A_FOLDER"], ["bad_name", "IO"], ["link", "OUTSIDE"], ["too_large", "TOO_LARGE"], ["changing", "BUSY"], ["not_running", "ASLEEP"], ["not_supported", "DISABLED"], ["toString", "DISABLED"]]) {
        await assert.rejects(reader({ read: () => ({ problem }) }).look.call({ op: "read", path: "f" }), code(name), problem);
    }
});

test("a provider that never answers has an end", async () => {
    let heard;
    const { look } = reader({ list: ({ signal }) => { heard = signal; return new Promise(() => {}); } }, { timeoutMs: 30 });
    await assert.rejects(look.call({ op: "list", path: "" }), code("TIMEOUT"));
    assert.equal(heard.aborted, true);
});

test("one request has one end, however many calls it needs", async () => {
    const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const { look, asked } = reader({
        list: () => ({ entries: Array.from({ length: 48 }, (_, index) => ({ name: `r${index}`, kind: "folder", size: 0, modifiedAt: 1 })) }),
        stat: async () => { await wait(60); return { problem: "not_found" }; }, git: () => assert.fail("no Git"),
    }, { timeoutMs: 150 });
    const began = Date.now();
    await assert.rejects(look.git({ what: "repos" }), code("TIMEOUT"));
    assert.ok(Date.now() - began < 260, `${Date.now() - began} ms`);
    const before = asked.length;
    await wait(100);
    assert.equal(asked.length, before, "nothing is asked after the end");
});

test("the repositories are the folder itself, or the folders in it; Git runs in the one that is asked for", async () => {
    const there = new Set(["app/.git", "lib/.git"]);
    const files = {
        list: () => ({ entries: ["lib", "app", "docs", "node_modules", ...(there.has(".git") ? [".git"] : [])].map((name) => ({ name, kind: "folder", size: 0, modifiedAt: 1 })) }),
        stat: ({ path }) => (there.has(path) ? { kind: "folder", size: 0, modifiedAt: 1 } : { problem: "not_found" }),
        git: ({ args }) => (args.includes("log") ? { exitCode: 0, stdout: "", stderr: "", truncated: false } : { exitCode: 1, stdout: "", stderr: "", truncated: false }),
    };
    const { look, asked } = reader(files);
    assert.deepEqual(await look.git({ what: "repos" }), { top: false, repos: ["app", "lib"], truncated: false });
    assert.equal(asked.some(([, path]) => path.startsWith("node_modules")), false);
    assert.equal((await look.git({ what: "log", repo: "app" })).repo, true);
    const runs = asked.filter(([name]) => name === "git");
    assert.deepEqual([...new Set(runs.map(([, path]) => path))], ["app"]);
    assert.deepEqual(await look.git({ what: "log", repo: "docs" }), { repo: false });
    await assert.rejects(look.git({ what: "log", repo: "../x" }), code("OUTSIDE"));
    there.add(".git");
    assert.deepEqual(await look.git({ what: "repos" }), { top: true, repos: [], truncated: false });
    assert.deepEqual(await reader({ ...files, git: () => ({ refused: "its settings run a program" }) }).look.git({ what: "log", repo: "app" }), { repo: true, available: false, reason: "its settings run a program" });
    const { git: _git, ...without } = files;
    assert.deepEqual(await reader(without).look.git({ what: "status" }), { repo: false, enabled: false });
});

test("a profile names its own folders, and a wrong one is refused", () => {
    const profile = { profileId: "one", revision: "1", label: "One", accessSummary: "", modes: ["dedicated"], available: true, programs: [], supportsBackground: true };
    assert.deepEqual(validateToolsSandboxProfile({ ...profile, ownFolders: [folder] }).ownFolders, [folder]);
    assert.equal(Object.hasOwn(validateToolsSandboxProfile({ ...profile, ownFolders: [] }), "ownFolders"), false);
    for (const ownFolders of ["/work", [folder, folder], [{ name: "a b", path: "/w" }], [{ name: "w", path: "w" }], [{ name: "w", path: "/" }], [{ name: "w", path: "/a/../b" }], [{ ...folder, more: 1 }], [null], Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, path: "/w" }))]) {
        assert.throws(() => validateToolsSandboxProfile({ ...profile, ownFolders }), /ownFolders/, JSON.stringify(ownFolders));
    }
});

test("the calls of a provider wait for its start, and half a set of calls is refused", async () => {
    const provider = (files) => ({ id: "p", listProfiles: async () => [], acquire: async () => {}, releaseSession: async () => {}, stop: async () => {}, release: async () => {}, files });
    assert.throws(() => new ToolsSandboxProviderRegistry().register(provider({ list: async () => {} })), /list\(\), stat\(\) and read\(\)/);
    const steps = [], registry = new ToolsSandboxProviderRegistry();
    class Files { name = "mine"; async list() { steps.push(`list ${this.name}`); return { entries: [] }; } async stat() {} async read() {} }
    registry.register({ ...provider(new Files()), init: async () => { await null; steps.push("init"); } });
    await registry.startProviders(() => ({}));
    await registry.get("p").files.list({});
    assert.deepEqual([steps, registry.get("p").files.git], [["init", "list mine"], undefined]);
    const rootsOf = (workspaceRoots) => { const one = new ToolsSandboxProviderRegistry(); one.register(provider(Object.assign(new Files(), { workspaceRoots }))); return one.get("p").files.workspaceRoots; };
    assert.deepEqual([rootsOf(["git"]), rootsOf(undefined)], [["git"], undefined]);
    for (const wrong of ["git", ["a/b"], [""], [null], ["a", "b", "c", "d", "e"]]) assert.throws(() => rootsOf(wrong), /workspaceRoots/, JSON.stringify(wrong));
});

const ANA = { provider: "test", subject: "ana", isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
test("the button wakes a sandbox that sleeps, and never ends anything in one that runs", async () => {
    for (const [states, starts, state] of [[["stopped"], 1, "running"], [["running"], 0, "running"], [["stopping", "stopping", "stopped"], 1, "running"], [["starting"], 1, "running"]]) {
        const steps = [], box = { sandboxId: "box", ownerId: canonicalToolsSandboxOwnerId(ANA), version: 3, computeState: states[0] };
        const store = {
            getSessionSandboxBinding: async () => ({ sessionId: "s1", lifetimeId: "life-1", kind: "dedicated", sandboxId: "box", membershipState: "active" }),
            getToolsSandbox: async () => { if (states.length > 1) box.computeState = states.shift(); else if (states[0] && !steps.length) box.computeState = states[0]; return { ...box }; },
            requestToolsSandboxComputeStop: async () => { throw new Error("it was stopped"); },
        };
        const controlHost = { resolveContext: async () => ({ catalog: {} }), channel: { startSandbox: async () => { steps.push("start"); box.computeState = "running"; } } };
        const sut = new ToolsSandboxManagementService({ store, providerRegistry: new ToolsSandboxProviderRegistry(), controlHost });
        const first = states[0];
        assert.deepEqual(await sut.restartToolsSandbox(ANA, { sessionId: "s1", onlyIfStopped: true }), { sandboxId: "box", state, version: 3, endedCalls: [] }, first);
        assert.equal(steps.length, starts, first);
        await assert.rejects(sut.restartToolsSandbox({ ...ANA, subject: "ben" }, { sessionId: "s1", onlyIfStopped: true }), { status: 404 });
        await assert.rejects(sut.restartToolsSandbox(ANA, { sessionId: "s1", onlyIfStopped: "yes" }), /onlyIfStopped/);
        await assert.rejects(sut.restartToolsSandbox(ANA, { sessionId: "s1", onlyIfStopped: true, originatingSessionId: "s1" }), { code: "FORBIDDEN" });
    }
});

test("looks into sandboxes do not hold the folders of other people, and whole files share the two places of all", async () => {
    const looks = await Promise.all(Array.from({ length: 6 }, () => acquireFileCallSlot(SANDBOX_LOOK_OP, 20)));
    await assert.rejects(acquireFileCallSlot(SANDBOX_LOOK_OP, 20), code("BUSY"));
    (await acquireFileCallSlot("list", 20))();
    const files = [await acquireFileCallSlot("read", 20), await acquireFileCallSlot("read", 20)];
    await assert.rejects(acquireFileCallSlot("read", 20), code("BUSY"));
    for (const release of [...looks, ...files]) release();
});

test("at most 50 folders are searched for repositories, and nobody looks into node_modules", async () => {
    const entry = (name) => ({ name, kind: "folder", size: 0, modifiedAt: 1 });
    const names = ["node_modules", ...Array.from({ length: 60 }, (_, index) => `r${String(index).padStart(2, "0")}`)];
    let atOnce = 0, most = 0;
    const { look, asked } = reader({
        list: () => ({ entries: names.map(entry) }),
        stat: async ({ path }) => { atOnce += 1; most = Math.max(most, atOnce); await new Promise((resolve) => { setTimeout(resolve, 1); }); atOnce -= 1; return path === ".git" ? { problem: "not_found" } : entry(""); },
        git: () => assert.fail("no Git for the search"),
    });
    const { repos, truncated } = await look.git({ what: "repos" });
    assert.deepEqual([repos.length, repos.at(-1), truncated], [50, "r49", true]);
    assert.deepEqual(asked.filter(([call]) => call === "list").map(([, path]) => path), [""], "only the folder itself is listed");
    assert.deepEqual([asked.some(([, path]) => path.includes("node_modules")), most], [false, 8]);
    assert.equal(asked.length, 51, "one list, and one call for each folder that is searched");
    const cut = reader({ list: () => ({ entries: [entry("a"), entry("b"), { ...entry(".git"), kind: "file" }] }), git: () => assert.fail("no Git") }, { maxEntries: 2 });
    assert.deepEqual(await cut.look.git({ what: "repos" }), { top: true, repos: [], truncated: false }, "a worktree has a file .git, and it is the last one in a long list");
});

test("an answer that failed is an error, never an empty folder and never a folder without repositories", async () => {
    const busy = Object.assign(new Error("429"), { code: "PROVIDER_UNAVAILABLE" });
    const fails = () => { throw busy; };
    await assert.rejects(reader({ list: fails }).look.call({ op: "list", path: "" }), busy);
    for (const files of [{ list: fails }, { stat: ({ path }) => { if (path === "app/.git") throw busy; return { problem: "not_found" }; }, list: () => ({ entries: [{ name: "app", kind: "folder", size: 0, modifiedAt: 1 }] }) }]) {
        await assert.rejects(reader({ git: fails, ...files }).look.git({ what: "repos" }), busy);
    }
    await assert.rejects(reader({ git: fails, stat: fails }).look.git({ what: "status", repo: "app" }), busy, "not \"no repository\"");
    assert.deepEqual(await reader({ list: () => ({ entries: [] }) }).look.call({ op: "list", path: "" }), { ok: true, entries: [], truncated: false, readOnly: true });
});
