/**
 * A legacy Shared sandbox (retained with a home sub-folder before the rule)
 * is refused by the composed provider before any of its folders is described:
 * the home provider is not called for it. Lease release is exempt.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { combineWorkspaceProviders, describeWorkspaceForSandbox } from "../../dist/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox repo checkouts need Linux-only Git safety checks";

const OWNER = { provider: "idp", subject: "user-ana", email: "ana@example.invalid", displayName: "Ana" };
const HOME = "users/ana_example.invalid";
const SUB = `${HOME}/notes`;
const HOST_TOKEN = "tsbx-host-token-only";
const TEXT = "A sandboxed session cannot use a sub-folder of your home as a workspace folder. Use your home folder.";

describe("legacy Shared sandbox with a home sub-folder (composed provider)", () => {
    let fixture;
    let baseDir;
    let service;
    let combined;
    const homeCalls = [];

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-home-sub-")));
        const repoRoot = path.join(baseDir, "a");
        const homeRoot = path.join(baseDir, "home");
        const sharedRoot = path.join(baseDir, "shared");
        for (const dir of [repoRoot, homeRoot, sharedRoot]) {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, MARKER_FILE), "ok\n");
        }
        fs.mkdirSync(path.join(homeRoot, SUB), { recursive: true });
        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: path.join(baseDir, "state.json"),
            hostToken: HOST_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
            },
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        const serviceUrl = await service.listen(0);
        const home = createHomeProvider({
            root: { name: "home", path: homeRoot },
            getCatalog: () => ({ async getSession() { return null; } }),
            defaultExtras: ["shared"],
            seedDir: null,
            serviceUrl,
            hostToken: HOST_TOKEN,
        });
        const describeHome = home.describeForSandbox.bind(home);
        home.describeForSandbox = async (req) => {
            homeCalls.push(req.target.workspace?.folder ?? "");
            return describeHome(req);
        };
        combined = combineWorkspaceProviders([
            createRepoWorkspaceProvider({ roots: [{ name: "a", path: repoRoot }], serviceUrls: { a: serviceUrl }, hostToken: HOST_TOKEN }),
            createPlainRootProvider({ roots: [{ name: "shared", path: sharedRoot, readOnly: true }], serviceUrl, hostToken: HOST_TOKEN }),
            home,
        ]);
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    const signal = () => new AbortController().signal;
    // Retained straight through the provider: what a sandbox made before the rule holds.
    const retainLegacy = async (sandboxId, workspace, defaults) => {
        const retained = await combined.retainForSandbox({
            sandboxId, owner: OWNER, providerId: "proc", profileId: "p", profileRevision: "r1", workspace, defaults, signal: signal(),
        });
        assert.equal(retained.ok, true, JSON.stringify(retained));
        return retained;
    };
    const describeShared = (sandboxId, workspaceRef, opts) => describeWorkspaceForSandbox(combined, {
        owner: OWNER, providerId: "proc", profileId: "p", profileRevision: "r1", signal: signal(),
        target: { lifetime: "shared", sandboxId, workspaceRef },
    }, opts);

    it("a checkout with a home sub-folder extra: refused with no home-folder probe; release still describes", { skip: linuxOnly }, async () => {
        const retained = await retainLegacy("sbx-legacy-extra",
            { schema: 1, root: "a", folder: "cart", extra: { notes: { root: "home", folder: SUB, required: true } } },
            null);
        homeCalls.length = 0;
        const refused = await describeShared("sbx-legacy-extra", retained.workspaceRef);
        assert.equal(refused.ok, false);
        assert.equal(refused.code, "WORKSPACE_FORBIDDEN");
        assert.equal(refused.message, TEXT);
        assert.deepEqual(homeCalls, [], "the home provider must not be called for a refused legacy sandbox");

        const forRelease = await describeShared("sbx-legacy-extra", retained.workspaceRef, { forRelease: true });
        assert.equal(forRelease.ok, true, JSON.stringify(forRelease));
        assert.deepEqual(homeCalls, [SUB]);
    });

    it("a home sub-folder as the working folder: refused with no home-folder probe", async () => {
        const retained = await retainLegacy("sbx-legacy-work", { schema: 1, root: "home", folder: SUB }, null);
        homeCalls.length = 0;
        const refused = await describeShared("sbx-legacy-work", retained.workspaceRef);
        assert.equal(refused.ok, false);
        assert.equal(refused.code, "WORKSPACE_FORBIDDEN");
        assert.deepEqual(homeCalls, []);
    });
});
