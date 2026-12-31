/** Which files are only in the sandbox, and what happens when it sleeps or is another one. The provider and the store are stand-ins. */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { loadsFromSandbox, readLoadFiles } from "../../dist/workspace-loads.js";
import { SandboxSessionFiles, readArtifactInSandbox } from "../../dist/tools-sandbox-session-files.js";

// A Worker with sandboxes runs on Linux: on Windows, path.resolve puts a drive before each of these paths. And a promise that never
// comes fails after 20 seconds, also when a case has stopped the clock.
const test = (name, run) => nodeTest(name, { timeout: 20_000, skip: process.platform === "win32" && "sandboxes need a Linux Worker" }, run);

const FOLDERS = [{ name: "working", mountedAs: "work", path: "/ws/git/app", inSandbox: true }, { name: "deep", mountedAs: "deep", path: "/ws/git/app/mounted", inSandbox: false }, { name: "home", mountedAs: "home", path: "/ws/home/ana", inSandbox: false }];
const pod = (...names) => ({ folders: names.map((name) => ({ name, sourceRef: `git/${name}` })) });

const profileWith = (ownFolders) => ({ profileId: "linux", revision: "1", label: "Linux", accessSummary: "x", modes: ["dedicated"], available: true, supportsBackground: false, programs: ["bash"], ownFolders });

function session({ state = "running", listProfiles, os = "linux", ownFolders = [{ name: "work", path: "/work" }], last = pod("work", "deep", "home") } = {}) {
    const x = { asked: [], starts: [], lifetimeId: "life-1", row: { sandboxId: "box", ownerId: "ana", lifetime: "dedicated", providerId: "p", profileId: "linux", profileRevision: "1", workspaceRevision: "r1", computeState: state, allocationId: state === "running" ? "a1" : null, podWorkspace: state === "running" ? last : null, lastPodWorkspace: last } };
    const profile = profileWith(ownFolders);
    x.onRead = () => {};
    x.onStart = () => { x.row = { ...x.row, computeState: "running", allocationId: "a2", workspaceRevision: "r2", podWorkspace: pod("work", "deep", "home"), lastPodWorkspace: pod("work", "deep", "home") }; };
    x.files = new SandboxSessionFiles({
        sessionId: "s1", lifetimeId: "life-1", sandboxId: "box", sandboxOs: os, profileId: "linux", folders: FOLDERS, workspace: pod("work", "deep", "home"),
        provider: { listProfiles: listProfiles ?? (async () => [profile]), files: { read: async ({ folder, path, binding }) => { x.asked.push([folder.name, path, binding.allocationId]); x.onRead(); return { bytes: Buffer.from("text"), modifiedAt: 1 }; } } },
        authority: { requireSessionSandboxBinding: async () => ({ lifetimeId: x.lifetimeId, sandboxId: "box", membershipState: "active" }), getToolsSandbox: async () => x.row },
        start: async (caller) => { x.starts.push(caller); x.onStart(); },
    });
    x.read = async (path, caller = {}) => (await readArtifactInSandbox(x.files, await x.files.place(path), caller)).toString();
    return x;
}

test("the deepest folder decides, over the session's folders and the own folders of the profile", async () => {
    const { files } = session();
    const at = async (path) => { const place = await files.place(path); return place && [place.folder.name, place.path]; };
    assert.deepEqual(await at("/ws/git/app/x/../a.txt"), ["working", "a.txt"]);
    assert.deepEqual(await at("/ws/git/app"), ["working", ""]);
    assert.deepEqual(await at("/work/a.txt"), ["work", "a.txt"]);
    for (const path of ["/ws/git/app/mounted/a.txt", "/ws/home/ana/a.txt", "/ws/git/app/../../home/ana/a.txt", "/work/a\0b", "/ws/git/app2/a.txt", "/workshop/a.txt", "/etc/passwd"]) assert.equal(await at(path), null, path);
});

test("a Windows path finds its folder too, also an own folder that this host does not have", async () => {
    const { files } = session({ os: "windows" });
    const at = async (path) => { const place = await files.place(path); return place && [place.folder.name, place.path, place.file]; };
    assert.deepEqual(await at("C:\\work\\out\\a.txt"), ["work", "out/a.txt", "/work/out/a.txt"]);
    assert.deepEqual(await at("C:\\ws\\git\\app\\a.txt"), ["working", "a.txt", "/ws/git/app/a.txt"]);
    assert.equal(await at("C:\\ws\\home\\ana\\a.txt"), null);
});

test("a folder of the session never waits for the provider. For another path, no answer is an error, and the next one asks again", async () => {
    let asked = 0;
    const { files } = session({ listProfiles: async () => { asked += 1; throw new Error("away"); } });
    assert.equal(await files.place("/ws/home/ana/a.txt"), null);
    assert.equal((await files.place("/ws/git/app/a.txt")).path, "a.txt");
    assert.equal(asked, 0);
    await Promise.all([1, 2].map(() => assert.rejects(files.place("/work/a.txt"), /away/)));
    assert.equal(asked, 1);
    await assert.rejects(files.place("/work/a.txt"), /away/);
    assert.equal(asked, 2);
    await assert.rejects(session({ listProfiles: async () => [] }).files.place("/work/a.txt"), /does not list the profile/);
});

test("asleep: the sandbox starts once, and the file is read once more", async () => {
    const x = session({ state: "stopped" }), signal = new AbortController().signal;
    assert.equal(await x.read("/ws/git/app/docs/a.txt", { signal, workflowStep: "n1" }), "text");
    assert.deepEqual([x.starts, x.asked], [[{ signal, workflowStep: "n1" }], [["working", "docs/a.txt", "a2"]]]);
    x.row = { ...x.row, computeState: "stopped", allocationId: null };
    x.onStart = () => {};
    await assert.rejects(x.read("/ws/git/app/docs/a.txt"), { code: "WORKSPACE_FILES_ASLEEP" });
    x.onStart = () => { throw new Error("no room"); };
    await assert.rejects(x.read("/ws/git/app/docs/a.txt"), /no room/);
});

test("a sandbox that runs without a new folder of the session starts again with it", async () => {
    // Also when it started without any folder, and the folders of an earlier start are still written down.
    for (const change of [{ podWorkspace: pod("deep", "home") }, { workspaceRevision: "", podWorkspace: null }]) {
        const x = session();
        x.row = { ...x.row, ...change };
        assert.equal(await x.read("/ws/git/app/a.txt"), "text");
        assert.deepEqual([x.starts.length, x.asked], [1, [["working", "a.txt", "a2"]]]);
    }
    // An older version wrote down no folders.
    const old = session({ last: null });
    assert.deepEqual([await old.read("/ws/git/app/a.txt"), old.starts.length], ["text", 0]);
});

test("another session with the same ID, or another start: nothing is given, and nothing is woken", async () => {
    const x = session();
    x.onRead = () => { x.row = { ...x.row, allocationId: "a9" }; };
    await assert.rejects(x.read("/ws/git/app/a.txt"), { code: "WORKSPACE_FILES_BUSY", message: /started again/ });
    x.lifetimeId = "life-2";
    await assert.rejects(x.read("/ws/git/app/a.txt"), /not in its sandbox any more/);
    assert.deepEqual([x.starts, x.asked.length], [[], 1]);
});

test("write_artifact names the file after the path in the sandbox, and saves nothing after a Stop", async () => {
    const x = session({ os: "windows" }), saved = [], stop = new AbortController();
    const tool = createArtifactTools({ blobStore: { uploadArtifactFromFile: async (_session, filename) => { saved.push(filename); return { filename }; } } }).find((one) => one.name === "write_artifact");
    const write = () => tool.handler({ fromFile: "C:\\work\\out\\a.txt" }, { sessionId: "s1", durableSessionId: "s1", turnSignal: stop.signal, toolsSandboxArtifacts: { bindingKind: "dedicated", sandboxOs: "windows", sandboxFiles: x.files } });
    assert.equal(JSON.parse(await write()).success, true);
    x.onRead = () => stop.abort();
    const second = await write().then(JSON.parse, (error) => ({ error }));
    assert.notEqual(second.success, true);
    assert.deepEqual(saved, ["a.txt"]);
});

test("the start of a turn: the sandbox, this host when the sandbox never had the folder, or nothing with a reason", async () => {
    const look = async (reader, at) => Buffer.from((await reader.bytes(at)).bytes).toString();
    const file = "/ws/git/app/a.txt", from = (x) => x.files.atTurnStart(file, look);
    const running = session();
    assert.deepEqual([await from(running), running.starts.length], [{ from: "sandbox", value: "text" }, 0]);
    assert.deepEqual(await running.files.atTurnStart("/ws/home/ana/a.txt", look), { from: "host" });
    for (const x of [session({ state: "requested", last: null }), session({ state: "stopped", last: pod("deep", "home") }), session({ last: pod("deep", "home") })]) {
        assert.deepEqual([await from(x), x.starts.length, x.asked], [{ from: "host" }, 0, []]);
    }
    const asleep = session({ state: "stopped" });
    assert.deepEqual([await Promise.all([from(asleep), from(asleep)]), asleep.starts.length], [[{ from: "sandbox", value: "text" }, { from: "sandbox", value: "text" }], 1]);
    const stops = session();
    stops.onRead = () => { stops.onRead = () => {}; stops.row = { ...stops.row, computeState: "stopped", allocationId: null, podWorkspace: null }; };
    assert.deepEqual([await from(stops), stops.starts.length], [{ from: "sandbox", value: "text" }, 1], "the idle stop ended during the first look");
    const broken = session({ state: "stopped" });
    broken.onStart = () => { throw new Error("no room"); };
    for (let i = 0; i < 2; i++) assert.match((await from(broken)).reason, /only in the sandbox.*no room/);
    assert.equal(broken.starts.length, 1, "a turn waits for one start only");
    const silent = session({ listProfiles: async () => { throw new Error("away"); } });
    assert.deepEqual([await from(silent), await silent.files.atTurnStart("/ws/home/ana/a.txt", look)], [{ from: "sandbox", value: "text" }, { from: "host" }]);
    const other = session();
    other.lifetimeId = "life-2";
    assert.equal((await from(other)).from, "nowhere");
});

test("a file that was read in the sandbox before comes from this host only when the sandbox never started", async () => {
    const from = (x) => x.files.atTurnStart("/ws/git/app/a.txt", async (reader, at) => Buffer.from((await reader.bytes(at)).bytes).toString(), { isFromSandbox: true });
    const never = session({ state: "requested", last: null });
    assert.deepEqual([await from(never), never.starts.length], [{ from: "host" }, 0]);
    // The last start had other folders, or none.
    const without = [{ computeState: "stopped", lastPodWorkspace: pod("deep") }, { computeState: "running", allocationId: "a1", podWorkspace: pod("deep") }, { computeState: "stopped", lastPodWorkspace: null, workspaceRevision: "", lastStoppedAt: new Date() }];
    for (const change of without) {
        const x = session({ state: "stopped" });
        x.row = { ...x.row, ...change };
        assert.deepEqual([await from(x), x.starts.length], [{ from: "sandbox", value: "text" }, 1]);
    }
});

test("a start that takes too long does not hold the turn, and all looks have one limit together", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const x = session({ state: "stopped" });
    let started;
    const waits = new Promise((resolve) => { started = resolve; });
    x.onStart = () => {};
    x.files._session.start = () => { started(); return new Promise(() => {}); };
    const answer = x.files.atTurnStart("/ws/git/app/a.txt", async () => "never");
    await waits;
    t.mock.timers.tick(60_000);
    assert.match((await answer).reason, /no answer within 60 seconds/);
    const slow = session({ state: "stopped" });
    slow.files._session.start = () => new Promise((resolve) => setTimeout(() => { slow.onStart(); resolve(); }, 40_000));
    let isReading;
    const reads = new Promise((resolve) => { isReading = resolve; });
    const both = slow.files.atTurnStart("/ws/git/app/a.txt", () => { isReading(); return new Promise(() => {}); });
    await new Promise(setImmediate);
    t.mock.timers.tick(40_000);
    await reads;
    t.mock.timers.tick(20_000);
    assert.match((await both).reason, /no answer within 60 seconds/);
});

test("a skill or an agent by path: the folder, its SKILL.md, and the words of today for what cannot be loaded", async () => {
    const x = session(), folder = { root: "git", rootPath: "/ws/git", path: "/ws/git/app" };
    const kinds = { skills: "folder", "skills/SKILL.md": "file", "a.agent.md": "file", "notes.txt": "file", link: "link" };
    x.files._session.provider.files.stat = async ({ path }) => (kinds[path] ? { kind: kinds[path], size: 4, modifiedAt: 1 } : { problem: "not_found" });
    x.files._session.provider.files.read = async ({ path, maxBytes }) => {
        x.asked.push(maxBytes);
        return kinds[path] === "file" ? (path === "notes.txt" ? { problem: "too_large" } : { bytes: Buffer.from(`text of ${path}`), modifiedAt: 1 }) : { problem: kinds[path] === "link" ? "link" : "not_found" };
    };
    const read = async (kind, path) => (await readLoadFiles([{ kind, absolute: `/ws/git/app/${path}`, folder }], { strictNoFollow: true, ...loadsFromSandbox(x.files, {}) }))[0];
    const skill = { ok: true, realPath: "/ws/git/app/skills/SKILL.md", folder: "/ws/git/app/skills", content: "text of skills/SKILL.md" };
    assert.deepEqual([await read("skill", "skills"), await read("skill", "skills/SKILL.md")], [skill, skill]);
    assert.deepEqual(await read("agent", "a.agent.md"), { ok: true, realPath: "/ws/git/app/a.agent.md", content: "text of a.agent.md" });
    const reasons = [["skill", "gone", "no such file or folder"], ["skill", "notes.txt", "a skill is a folder with a SKILL.md, or that SKILL.md file"], ["agent", "notes.txt", "larger than 64 KB"], ["agent", "link", "traverses a symbolic link"]];
    for (const [kind, path, reason] of reasons) assert.deepEqual(await read(kind, path), { ok: false, reason });
    assert.ok(x.asked.every((bytes) => bytes === 64 * 1024));
});
