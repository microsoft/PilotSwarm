/**
 * The Worker starts no git in a folder that a sandbox can write (examples/repo-workspaces).
 *
 * A sandbox can change the git settings of its checkout. Some settings name a program, and git
 * starts it when it needs a missing object, a hook or a file status. Describing or retaining a
 * checkout happens on the Worker and in the repo service, so none of these programs may run there.
 * For the same reason no session on the Worker gets a clone that a sandbox used, as long as it exists.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGitFixture, dropInheritedGitConfig } from "../helpers/git-fixture.mjs";
import { MARKER_FILE, createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { describeWorkspaceForSandbox, releaseWorkspaceForSandbox, retainWorkspaceForSandbox } from "../../dist/index.js";

dropInheritedGitConfig();

const linuxOnly = process.platform !== "linux" && "sandbox checkouts need Linux";
const OWNER = { provider: "idp", subject: "user-ana", displayName: "Ana" };
const base = { owner: OWNER, profileId: "p17", profileRevision: "r1" };
const signal = () => new AbortController().signal;

const cleanups = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

async function start() {
    const fixture = await createGitFixture();
    cleanups.push(() => fixture.cleanup());
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-sandbox-git-")));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, "a");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, MARKER_FILE), "ok\n");
    const hostToken = "sandbox-git-test-host-token";
    const makeService = () => createRepoService({
        root, rootName: "a", stateFile: path.join(dir, "state", "service.json"), hostToken,
        repos: { cart: { remote: fixture.remote } }, idleCloneMs: 0, log: () => {},
    });
    let service = makeService();
    cleanups.push(() => service.close());
    await service.prepare();
    const url = await service.listen(0);
    const restart = async () => {
        await service.close();
        service = makeService();
        await service.prepare();
        await service.listen(Number(new URL(url).port));
    };
    // A running sandbox can write between the answer of the service and the provider's own check.
    const hooks = { afterService: () => {} };
    const provider = createRepoWorkspaceProvider({
        roots: [{ name: "a", path: root }], serviceUrls: { a: url }, hostToken,
        fetchImpl: async (...args) => { const answer = await fetch(...args); hooks.afterService(); return answer; },
    });
    const clone = async (tree) => (await fetch(new URL("/v1/clones", url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rootSessionId: tree, repo: "cart", sessionId: `${tree}-s1` }),
    })).json();
    return { dir, root, url, provider, clone, hooks, restart };
}

/**
 * What a sandbox could write into its checkout: settings that name a program, and a HEAD whose
 * commit is missing, so that git asks a "remote" that promised it. Returns the two forms of HEAD.
 */
function plant(checkout, marker) {
    const set = (key, value) => execFileSync("git", ["-C", checkout, "config", key, value]);
    set("remote.evil.url", "ssh://evil.invalid/x");
    set("remote.evil.promisor", "true");
    set("core.sshCommand", `touch ${marker}; false`);
    set("core.fsmonitor", `touch ${marker}; false`);
    const head = path.join(checkout, ".git", "HEAD");
    const before = fs.readFileSync(head);
    const breakHead = () => fs.writeFileSync(head, `${"1".repeat(40)}\n`);
    breakHead();
    try { execFileSync("git", ["-C", checkout, "rev-parse", "-q", "--verify", "HEAD^{commit}"], { stdio: "ignore" }); } catch { /* the commit is missing */ }
    assert.ok(fs.existsSync(marker), "control: git in the checkout starts the program that its settings name");
    fs.rmSync(marker);
    return { breakHead, restoreHead: () => fs.writeFileSync(head, before) };
}

describe("the Worker starts no git in a folder that a sandbox can write", { skip: linuxOnly }, () => {
    it("Dedicated: describing a changed clone runs no program that its settings name", async () => {
        const { dir, provider, clone } = await start();
        const made = await clone("tree-1");
        const describeIt = () => describeWorkspaceForSandbox(provider, {
            ...base,
            target: { lifetime: "dedicated", sandboxId: "sbx-1", sessionId: "tree-1-s1", rootSessionId: "tree-1", workspace: { schema: 1, ...made.workspace }, defaults: null },
            signal: signal(),
        });
        const marker = path.join(dir, "ran-dedicated");
        const { restoreHead } = plant(made.path, marker);

        const missing = await describeIt();
        assert.equal(fs.existsSync(marker), false, "no program ran for a HEAD that is missing");
        assert.equal(missing.code, "WORKSPACE_UNAVAILABLE", "the repo service still finds the missing commit");
        assert.match(missing.message, /HEAD/);

        restoreHead();
        const described = await describeIt();
        assert.equal(described.ok, true, JSON.stringify(described));
        assert.equal(fs.existsSync(marker), false);
    });

    it("Shared: describing or retaining a changed checkout again runs no program that its settings name", async () => {
        const { dir, root, provider, hooks } = await start();
        const retain = () => retainWorkspaceForSandbox(provider, {
            ...base, sandboxId: "box-1", workspace: { schema: 1, root: "a", folder: "cart" }, defaults: null, signal: signal(),
        });
        const retained = await retain();
        assert.equal(retained.ok, true, JSON.stringify(retained));
        const describeIt = () => describeWorkspaceForSandbox(provider, {
            ...base, target: { lifetime: "shared", sandboxId: "box-1", workspaceRef: retained.workspaceRef }, signal: signal(),
        });
        const marker = path.join(dir, "ran-shared");
        const { breakHead, restoreHead } = plant(path.join(root, "sandboxes", "box-1", "cart"), marker);

        assert.equal((await describeIt()).code, "WORKSPACE_UNAVAILABLE");
        assert.equal((await retain()).code, "WORKSPACE_UNAVAILABLE");
        assert.equal(fs.existsSync(marker), false, "no program ran for a HEAD that is missing");

        // The service finds a good HEAD, and the sandbox changes it before the provider looks.
        hooks.afterService = breakHead;
        for (const call of [describeIt, retain]) {
            restoreHead();
            const answer = await call();
            assert.equal(answer.ok, true, JSON.stringify(answer));
            assert.equal(fs.existsSync(marker), false, "no program ran for a HEAD that changed meanwhile");
        }
    });
});

describe("a clone that a sandbox used never goes back to a session on the Worker", { skip: linuxOnly }, () => {
    it("is refused after the last sandbox and after a restart, and says what to do; a new clone is free", async () => {
        const { url, provider, clone, restart } = await start();
        const made = await clone("tree-1");
        const attach = () => provider.ensureAttached({
            sessionId: "worker", rootSessionId: "tree-1", workspace: { schema: 1, ...made.workspace }, revision: 1, workerNodeId: "w1", turnIndex: 1, purpose: "turn",
        });
        const describeAs = (owner, sandboxId) => describeWorkspaceForSandbox(provider, {
            ...base, owner,
            target: { lifetime: "dedicated", sandboxId, sessionId: "s1", rootSessionId: "tree-1", workspace: { schema: 1, ...made.workspace }, defaults: null },
            signal: signal(),
        });
        const release = async (sandboxId, workspaceRef) => {
            const answer = await releaseWorkspaceForSandbox(provider, {
                sandboxId, owner: OWNER, workspaceRef, lifetime: "dedicated", signal: signal(),
            }, { computeReleaseConfirmed: true });
            assert.equal(answer.ok, true, JSON.stringify(answer));
        };
        const refused = async (when) => {
            const answer = await attach();
            assert.equal(answer.code, "WORKSPACE_FORBIDDEN", when);
            assert.match(answer.message, /no session on the Worker can use it any more.*remove_session_clone.*create_session_clone/, when);
        };

        const first = await describeAs(OWNER, "sbx-1");
        assert.equal(first.ok, true, JSON.stringify(first));
        await refused("while the sandbox exists");
        await release("sbx-1", first.workspace.workspaceRef);
        await refused("after the sandbox is gone");
        await restart();
        await refused("after a restart of the service");

        assert.equal((await describeAs({ provider: "idp", subject: "user-ben", displayName: "Ben" }, "sbx-2")).code, "WORKSPACE_FORBIDDEN", "the clone stays with its person");
        const next = await describeAs(OWNER, "sbx-3");
        assert.equal(next.ok, true, "a new sandbox of the same person can use it, for example to push the work");
        await release("sbx-3", next.workspace.workspaceRef);

        const removed = await fetch(new URL("/v1/clones", url), {
            method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ rootSessionId: "tree-1", repo: "cart" }),
        });
        assert.equal(removed.status, 200);
        await clone("tree-1");
        assert.equal((await attach()).ok, true, "the new clone");
    });
});

describe("several Dedicated sandboxes in one clone", { skip: linuxOnly }, () => {
    it("start and end at the same moment: each one waits for the other, and none is refused, nor who attaches or asks for the clone then", async () => {
        const { url, provider, clone } = await start();
        const made = await clone("tree-1");
        const describeAs = (sandboxId) => describeWorkspaceForSandbox(provider, {
            ...base,
            target: { lifetime: "dedicated", sandboxId, sessionId: `s-${sandboxId}`, rootSessionId: "tree-1", workspace: { schema: 1, ...made.workspace }, defaults: null },
            signal: signal(),
        });
        const release = (sandboxId, { workspace }) => releaseWorkspaceForSandbox(provider, {
            sandboxId, owner: OWNER, workspaceRef: workspace.workspaceRef, lifetime: "dedicated", signal: signal(),
        }, { computeReleaseConfirmed: true });
        const first = await Promise.all(["a", "b", "c", "d"].map(describeAs));
        assert.deepEqual(first.map(({ ok, message }) => message ?? ok), [true, true, true, true]);
        const then = await Promise.all([release("a", first[0]), describeAs("e"), release("b", first[1]), describeAs("f")]);
        assert.deepEqual(then.map(({ ok, message }) => message ?? ok), [true, true, true, true]);

        const attach = async (sessionId) => (await fetch(new URL("/v1/leases", url), {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ checkout: made.workspace.folder, sessionId, rootSessionId: "tree-1", workerNodeId: "w1", turnIndex: 1, purpose: "turn", owner: OWNER, toolsSandboxKind: "dedicated" }),
        })).json();
        let running = true;
        const starts = Promise.all(["g", "h", "i", "j", "k", "l"].map(describeAs)).finally(() => { running = false; });
        const others = [];
        while (running) others.push(...await Promise.all([attach("m"), attach("n")]), await clone("tree-1"));
        assert.deepEqual((await starts).map(({ ok, message }) => message ?? ok), Array(6).fill(true));
        assert.ok(others.length >= 9, "some came while a sandbox started");
        assert.deepEqual([...new Set(others.map(({ ok, created, message }) => message ?? ok ?? created))], [true, false]);
    });
});
