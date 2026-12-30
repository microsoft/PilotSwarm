/** The reference workspace provider's Windows root (PS_WINDOWS_ROOT). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWorkspaceProvider, register } from "../../examples/repo-workspaces/index.mjs";

const roots = [{ name: "git", path: "/ws/git" }];
const base = {
    roots, serviceUrls: { git: "http://127.0.0.1:1" }, home: { name: "home", path: "/ws/home" }, defaultExtras: ["shared"],
    plainRoots: [{ name: "shared", path: "/ws/shared" }, { name: "win", path: "/ws/win" }],
    plainRootOwners: { win: { "dev:alice": "alice/trial1" } },
};
const target = (sandboxOs) => ({ providerId: "p", profileId: "x", profileRevision: "1", sandboxOs });
const ask = (provider, subject, sandboxOs) => provider.defaultFolders({
    sessionId: "s", rootSessionId: "s", isSystem: false,
    owner: subject ? { provider: "dev", subject } : null,
    ...(sandboxOs ? { target: target(sandboxOs) } : {}),
});
const forbidden = (error) => error.code === "WORKSPACE_FORBIDDEN" && !/alice|trial1|\/ws\//.test(error.message);

describe("PS_WINDOWS_ROOT", () => {
    it("gives a Windows session only its owner's exact folder, and refuses everyone else", async () => {
        const provider = createWorkspaceProvider({ ...base, windowsRoot: "win" });
        assert.deepEqual(await ask(provider, "alice", "windows"), { home: { name: "home", root: "win", folder: "alice/trial1", required: true } });
        for (const subject of ["bob", "Alice", "alice/trial1", null]) await assert.rejects(() => ask(provider, subject, "windows"), forbidden);
    });

    it("leaves Worker and Linux sessions as they are", async () => {
        const plain = createWorkspaceProvider(base);
        const provider = createWorkspaceProvider({ ...base, windowsRoot: "win" });
        const expected = await ask(plain, "alice");
        assert.deepEqual(expected, { home: { name: "home", root: "home", folder: "users/dev-alice" }, extra: { shared: { root: "shared" } } });
        for (const os of [undefined, "linux"]) assert.deepEqual(await ask(provider, "alice", os), expected);
    });

    it("without a Windows root, a Windows session gets no default folder, never a Linux one", async () => {
        assert.equal(await ask(createWorkspaceProvider(base), "alice", "windows"), null);
    });

    it("must name an owner-bound plain root", async () => {
        for (const windowsRoot of ["shared", "home", "nope"]) {
            assert.throws(() => createWorkspaceProvider({ ...base, windowsRoot }), /PS_WINDOWS_ROOT/);
        }
        const env = { PS_WORKSPACE_ROOTS: "git=/ws/git", REPO_SERVICE_URL: "http://127.0.0.1:1", PS_PLAIN_ROOTS: "win=/ws/win", PS_WINDOWS_ROOT: "win" };
        await assert.rejects(() => register({ registerTools() {}, setWorkspaceProvider() {} }, { env }), /PS_WINDOWS_ROOT/);
        let provider;
        await register({ registerTools() {}, setWorkspaceProvider(value) { provider = value; } },
            { env: { ...env, PS_PLAIN_ROOT_OWNERS: JSON.stringify(base.plainRootOwners) } });
        assert.equal((await ask(provider, "alice", "windows")).home.root, "win");
    });
});
