/**
 * Reference repo-workspaces sandbox security & storage tests:
 * - NB2 & AKS blocker: authenticated /v1/refs/mint, immutable ref metadata,
 *   symlink-free component walk, owner in /v1/refs/resolve, whole-root refusal,
 *   separate hostToken (no adminToken fallback)
 * - nm1: storage-specific lingering-delete pattern (.nfs + 24 '?') applied only
 *   to managed sandbox clones without hiding .nfsrc or altering Worker clones
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    combineWorkspaceProviders,
    describeWorkspaceForSandbox,
    retainWorkspaceForSandbox,
} from "../../dist/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox repo checkouts need Linux-only Git safety checks";

const OWNER_ANA = { provider: "idp", subject: "user-ana", email: "ana@example.invalid", displayName: "Ana" };
const OWNER_BEN = { provider: "idp", subject: "user-ben", email: "ben@example.invalid", displayName: "Ben" };
const HOST_TOKEN = "tsbx-host-token-only";
const ADMIN_TOKEN = "tsbx-admin-token-only";

describe("Repo-service ref mint/resolve security (NB2 + AKS host blocker + nm8)", () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let homeRoot;
    let sharedRoot;
    let extraRoot;
    let service;
    let serviceUrl;
    let combined;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-refs-sec-")));
        repoRoot = path.join(baseDir, "a");
        homeRoot = path.join(baseDir, "home");
        sharedRoot = path.join(baseDir, "shared");
        extraRoot = path.join(baseDir, "catalog");

        for (const dir of [repoRoot, homeRoot, sharedRoot, extraRoot]) {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, MARKER_FILE), "ok\n");
        }
        fs.mkdirSync(path.join(homeRoot, "users", "ana_example.invalid", "notes"), { recursive: true });
        fs.mkdirSync(path.join(homeRoot, "users", "ben_example.invalid", "secret"), { recursive: true });
        fs.mkdirSync(path.join(extraRoot, "docs"), { recursive: true });

        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile: path.join(baseDir, "state.json"),
            hostToken: HOST_TOKEN,
            adminToken: ADMIN_TOKEN,
            extraRoots: {
                home: { path: homeRoot, kind: "home", readOnly: false },
                shared: { path: sharedRoot, kind: "shared", readOnly: true },
                catalog: { path: extraRoot, kind: "plain", readOnly: false },
            },
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);

        combined = combineWorkspaceProviders([
            createRepoWorkspaceProvider({
                roots: [{ name: "a", path: repoRoot }],
                serviceUrls: { a: serviceUrl },
                hostToken: HOST_TOKEN,
            }),
            createPlainRootProvider({
                roots: [
                    { name: "shared", path: sharedRoot, readOnly: true },
                    { name: "catalog", path: extraRoot },
                ],
                serviceUrl,
                hostToken: HOST_TOKEN,
            }),
            createHomeProvider({
                root: { name: "home", path: homeRoot },
                getCatalog: () => ({ async getSession() { return null; } }),
                defaultExtras: ["shared"],
                seedDir: null,
                serviceUrl,
                hostToken: HOST_TOKEN,
            }),
        ]);
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("NB2 & nm8: /v1/refs/mint requires hostToken (rejects unauthenticated and adminToken) and never overwrites existing ref metadata", async () => {
        // 1. Unauthenticated mint -> 403.
        const unauth = await fetch(new URL("/v1/refs/mint", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "", readOnly: false }),
        });
        assert.equal(unauth.status, 403);

        // 2. adminToken MUST NOT be accepted as hostToken on mint or resolve (nm8).
        const adminMint = await fetch(new URL("/v1/refs/mint", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
            body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "" }),
        });
        assert.equal(adminMint.status, 403);

        const adminResolve = await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
            body: JSON.stringify({ refs: [] }),
        });
        assert.equal(adminResolve.status, 403);

        // 3. Mint read-only shared ref via trusted hostToken; attempting to re-mint with readOnly:false cannot upgrade it.
        const firstMint = await fetch(new URL("/v1/refs/mint", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "", readOnly: false }),
        });
        assert.equal(firstMint.status, 200);
        const firstData = await firstMint.json();

        const resolved1 = await (await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ refs: [firstData.sourceRef] }),
        })).json();
        assert.equal(resolved1.resolved[firstData.sourceRef].readOnly, true, "service-configured readOnly:true must win over caller body");
        assert.equal(resolved1.resolved[firstData.sourceRef].kind, "shared");

        // 4. External mint of git-objects or custom placement is refused (403/400).
        const evilPlacement = await fetch(new URL("/v1/refs/mint", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({
                kind: "git-objects",
                rootName: "a",
                relativePath: "repos/cart.git/objects",
                readOnly: false,
                placement: { relativeToRoot: "../../home/users/ben_example.invalid" },
            }),
        });
        assert.equal(evilPlacement.ok, false, "external caller must not mint or overwrite git-objects placement");
    });

    it("AKS blocker (a)(b)(c): symlink inside home to another user's folder is refused, whole home/git roots are refused, and resolve returns owner + kind", { skip: linuxOnly }, async () => {
        // (a) Symlink planted inside Ana's home pointing to Ben's home -> refused without minting any ref.
        const evilLink = path.join(homeRoot, "users", "ana_example.invalid", "to-ben");
        fs.symlinkSync(path.join(homeRoot, "users", "ben_example.invalid"), evilLink);
        try {
            const linkMint = await fetch(new URL("/v1/refs/mint", serviceUrl), {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
                body: JSON.stringify({
                    kind: "home",
                    rootName: "home",
                    relativePath: "users/ana_example.invalid/to-ben",
                    owner: OWNER_ANA,
                }),
            });
            assert.equal(linkMint.status, 403, "symlink component inside home must be refused");

            const descViaProvider = await describeWorkspaceForSandbox(combined, {
                owner: OWNER_ANA,
                providerId: "proc",
                profileId: "p17",
                profileRevision: "r1",
                target: {
                    lifetime: "dedicated",
                    sandboxId: "sbx-link-home",
                    sessionId: "sess-link-home",
                    rootSessionId: "tree-link-home",
                    workspace: null,
                    defaults: {
                        workingFolder: { name: "home", root: "home", folder: "users/ana_example.invalid/to-ben", required: true },
                        extra: [],
                    },
                },
                signal: new AbortController().signal,
            });
            assert.equal(descViaProvider.ok, false);
            assert.equal(descViaProvider.code, "WORKSPACE_FORBIDDEN");
        } finally {
            fs.rmSync(evilLink, { force: true });
        }

        // (c) Whole per-person root ("", "users") and whole Git root ("", "sessions", "sandboxes") are refused.
        for (const badBody of [
            { kind: "home", rootName: "home", relativePath: "", owner: OWNER_ANA },
            { kind: "home", rootName: "home", relativePath: "users", owner: OWNER_ANA },
            { kind: "home", rootName: "home", relativePath: "users/ben_example.invalid", owner: OWNER_ANA },
            { kind: "plain", rootName: "home", relativePath: "", owner: OWNER_ANA },
            { kind: "plain", rootName: "a", relativePath: "" },
            { kind: "checkout", rootName: "a", relativePath: "", owner: OWNER_ANA },
        ]) {
            const res = await fetch(new URL("/v1/refs/mint", serviceUrl), {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
                body: JSON.stringify(badBody),
            });
            assert.equal(res.ok, false, `whole-root or cross-owner mint must be refused: ${JSON.stringify(badBody)}`);
        }

        // (b) Valid retain + describe: resolve returns owner + ownerId + kind for checkout, home, shared, and git-objects.
        const retained = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-aks-owner",
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: {
                schema: 1,
                root: "a",
                folder: "cart",
                extra: { catalog: { root: "catalog", folder: "docs", required: true } },
            },
            defaults: {
                workingFolder: null,
                extra: [
                    { name: "home", root: "home", folder: "users/ana_example.invalid", home: true },
                    { name: "shared", root: "shared" },
                ],
            },
            signal: new AbortController().signal,
        });
        assert.equal(retained.ok, true, JSON.stringify(retained));

        const refs = retained.workspace.folders.map((f) => f.sourceRef);
        const resolvedResp = await fetch(new URL("/v1/refs/resolve", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` },
            body: JSON.stringify({ refs }),
        });
        assert.equal(resolvedResp.status, 200);
        const { resolved } = await resolvedResp.json();

        const byName = new Map(retained.workspace.folders.map((f) => [f.name, resolved[f.sourceRef]]));
        assert.equal(byName.get("work").kind, "checkout");
        assert.deepEqual(byName.get("work").owner, { provider: "idp", subject: "user-ana" });
        assert.equal(byName.get("work").ownerId, "idp:user-ana");
        assert.equal(byName.get("work").readOnly, false);

        assert.equal(byName.get("home").kind, "home");
        assert.deepEqual(byName.get("home").owner, { provider: "idp", subject: "user-ana" });
        assert.equal(byName.get("home").ownerId, "idp:user-ana");
        assert.equal(byName.get("home").relativePath, "users/ana_example.invalid");

        assert.equal(byName.get("shared").kind, "shared");
        assert.equal(byName.get("shared").owner, null);
        assert.equal(byName.get("shared").ownerId, null);
        assert.equal(byName.get("shared").readOnly, true);

        assert.equal(byName.get("git-objects-cart").kind, "git-objects");
        assert.equal(byName.get("git-objects-cart").readOnly, true);
        assert.ok(byName.get("git-objects-cart").placement?.relativeToRoot === "repos/cart.git/objects");
    });

    it("nm1: example repo-service uses 24-char lingering-delete pattern that hides lingering deletes without hiding .nfsrc or modifying Worker clones", { skip: linuxOnly }, async () => {
        // Ordinary Worker clone via POST /v1/clones must NOT get the sandbox transient exclude appended.
        const workerClone = await (await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-worker-clean", repo: "cart" }),
        })).json();
        const workerExclude = fs.readFileSync(path.join(workerClone.path, ".git", "info", "exclude"), "utf8");
        assert.equal(workerExclude.includes(".nfs"), false, "Worker clone .git/info/exclude must not be altered");

        // Managed named sandbox gets exact 24-char pattern that excludes lingering deletes but keeps .nfsrc visible.
        const ret = await retainWorkspaceForSandbox(combined, {
            sandboxId: "box-nm1",
            owner: OWNER_ANA,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: new AbortController().signal,
        });
        assert.equal(ret.ok, true);
        const exactPattern = ".nfs" + "?".repeat(24);
        assert.deepEqual(ret.workspace.transientEntryPatterns, [exactPattern]);

        const cloneDir = path.join(repoRoot, "sandboxes", "box-nm1", "cart");
        fs.writeFileSync(path.join(cloneDir, ".nfs00000000006c00490000001f"), "ghost");
        fs.writeFileSync(path.join(cloneDir, ".nfsrc"), "real config\n");
        const st = await git(["-C", cloneDir, "status", "--porcelain"]);
        assert.equal(st.includes(".nfs00000000006c00490000001f"), false, "28-char lingering file must be excluded");
        assert.equal(st.includes(".nfsrc"), true, "real .nfsrc must NOT be hidden");
    });
});
