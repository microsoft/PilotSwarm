/**
 * Security tests for the reference repo service (examples/repo-workspaces/repo-service.mjs):
 *   1. inspectClone executes no command configured in a clone's .git/config or .gitattributes
 *      (filter.<name>.clean, core.fsmonitor) and still reports dirty=true and unpushedCommits.
 *   2. inspectClone executes no command configured inside a submodule's config.
 *   3. appendManagedTransientExcludes follows no symlink at .git/info/exclude or .git/info:
 *      outside target file stays byte-equal, outside target directory stays empty, attach succeeds,
 *      and one skip event is logged.
 *   4. Minimal environment on every git call in a clone (no service tokens/secrets leaked);
 *      split index and unknown extensions report inspectError without falling back to the clone's .git.
 */
import { describe, it, after } from "node:test";
import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";
import {
    DEFAULT_TRANSIENT_ENTRY_PATTERNS,
    createRepoService,
} from "../../examples/repo-workspaces/repo-service.mjs";

const linuxOnly = process.platform !== "linux" && "private Git directory inspection and no-follow pins need Linux";

const OWNER_ANA = { provider: "idp", subject: "user-ana", email: "ana@example.invalid", displayName: "Ana" };
const cleanups = [];

after(async () => {
    for (const fn of cleanups.reverse()) {
        await fn();
    }
});

function makeMarkerScript(dir, name, markerPath, { passthroughStdin = false } = {}) {
    const scriptPath = path.join(dir, name);
    const body = [
        "#!/bin/sh",
        `printf 'RAN:%s\\n' "$0" >> ${JSON.stringify(markerPath)}`,
        ...(passthroughStdin ? ["cat"] : []),
        "exit 0",
        "",
    ].join("\n");
    fs.writeFileSync(scriptPath, body, { mode: 0o755 });
    return scriptPath;
}

async function startService(extra = {}) {
    const fx = await createGitFixture();
    cleanups.push(() => fx.cleanup());
    const events = [];
    // Named sandbox routes need the service credential; every call here carries it.
    const hostToken = extra.hostToken ?? "security-tests-host-token";
    // Deliberately use defaultRunGit (no runGit override) so real child-process env,
    // git-dir isolation, and flags are exercised unless a test explicitly supplies runGit.
    const service = createRepoService({
        root: fx.root,
        rootName: "fx",
        repos: { app: { remote: fx.remote } },
        idleCloneMs: 0,
        log: (entry) => events.push(entry),
        hostToken,
        ...extra,
    });
    const url = await service.listen();
    cleanups.push(() => service.close());
    const call = async (method, pathname, body, headers = {}) => {
        const res = await fetch(new URL(pathname, url), {
            method,
            headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}`, ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
    };
    return { fx, service, url, call, events };
}

describe("repo-service security: inspectClone and appendManagedTransientExcludes", { skip: linuxOnly }, () => {
    it("1. inspectClone does not run filter.t.clean or core.fsmonitor from clone config/.gitattributes and still reports dirty=true", async () => {
        const { call } = await startService();
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-c7-outside-1-")));
        cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));

        const made = await call("POST", "/v1/clones", { rootSessionId: "tree-sec-1", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        const cloneDir = made.body.path;

        const cleanMarker = path.join(outside, "filter-clean-ran.txt");
        const fsmonMarker = path.join(outside, "fsmonitor-ran.txt");
        const cleanScript = makeMarkerScript(outside, "clean.sh", cleanMarker, { passthroughStdin: true });
        const fsmonScript = makeMarkerScript(outside, "fsmonitor.sh", fsmonMarker);

        const trackedFiles = (await git(["-C", cloneDir, "ls-files"])).split("\n").filter(Boolean);
        assert.ok(trackedFiles.length > 0, "fixture repo must have at least one tracked file");
        const tracked = path.join(cloneDir, trackedFiles[0]);

        await git(["-C", cloneDir, "switch", "-q", "-c", "work/sec-unpushed"]);
        await git(["-C", cloneDir, "commit", "-q", "--allow-empty", "-m", "one unpushed commit"]);

        // Configure malicious filter.t.clean and core.fsmonitor AFTER setup git commands,
        // enable the filter via .gitattributes, and modify a tracked file.
        await git(["-C", cloneDir, "config", "filter.t.clean", cleanScript]);
        await git(["-C", cloneDir, "config", "core.fsmonitor", fsmonScript]);
        fs.writeFileSync(path.join(cloneDir, ".gitattributes"), "* filter=t\n");
        fs.appendFileSync(tracked, "\nmodified-for-inspect-test\n");

        assert.equal(fs.existsSync(cleanMarker), false, "precondition: clean marker must not exist before inspectClone");
        assert.equal(fs.existsSync(fsmonMarker), false, "precondition: fsmonitor marker must not exist before inspectClone");

        // Trigger inspectClone via DELETE /v1/clones.
        const del = await call("DELETE", "/v1/clones", { rootSessionId: "tree-sec-1", repo: "app" });
        assert.equal(del.status, 200, JSON.stringify(del.body));

        assert.equal(fs.existsSync(cleanMarker), false, "filter.t.clean script must NOT execute during inspectClone");
        assert.equal(fs.existsSync(fsmonMarker), false, "core.fsmonitor script must NOT execute during inspectClone");
        assert.equal(del.body.removal.inspectError, undefined, `unexpected inspectError: ${del.body.removal.inspectError}`);
        assert.equal(del.body.removal.dirty, true, "modified tracked file must still report dirty=true");
        assert.equal(del.body.removal.unpushedCommits, 1, "unpushed commit count must keep its meaning");
        assert.equal(del.body.removal.branch, "work/sec-unpushed");
        assert.match(String(del.body.removal.head), /^[0-9a-f]{40}$/);
    });

    it("2. inspectClone does not run filter.t.clean or core.fsmonitor configured inside a submodule", async () => {
        const { call } = await startService();
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-c7-outside-2-")));
        cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));

        // Build a small local submodule source repository.
        const subSrc = path.join(outside, "sub-src");
        fs.mkdirSync(subSrc, { recursive: true });
        await git(["init", "-q", subSrc]);
        fs.writeFileSync(path.join(subSrc, "sub.txt"), "initial\n");
        fs.writeFileSync(path.join(subSrc, ".gitattributes"), "* filter=t\n");
        await git(["-C", subSrc, "add", "sub.txt", ".gitattributes"]);
        await git(["-C", subSrc, "commit", "-q", "-m", "init submodule"]);

        const made = await call("POST", "/v1/clones", { rootSessionId: "tree-sec-2", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        const cloneDir = made.body.path;

        await git(["-C", cloneDir, "-c", "protocol.file.allow=always", "submodule", "-q", "add", subSrc, "sub"]);
        await git(["-C", cloneDir, "commit", "-q", "-m", "add submodule"]);

        const subCleanMarker = path.join(outside, "sub-filter-clean-ran.txt");
        const subFsmonMarker = path.join(outside, "sub-fsmonitor-ran.txt");
        const subCleanScript = makeMarkerScript(outside, "sub-clean.sh", subCleanMarker, { passthroughStdin: true });
        const subFsmonScript = makeMarkerScript(outside, "sub-fsmonitor.sh", subFsmonMarker);

        const subDir = path.join(cloneDir, "sub");
        await git(["-C", subDir, "config", "filter.t.clean", subCleanScript]);
        await git(["-C", subDir, "config", "core.fsmonitor", subFsmonScript]);
        fs.appendFileSync(path.join(subDir, "sub.txt"), "modified-inside-submodule\n");

        assert.equal(fs.existsSync(subCleanMarker), false, "precondition: sub clean marker must not exist before inspectClone");
        assert.equal(fs.existsSync(subFsmonMarker), false, "precondition: sub fsmonitor marker must not exist before inspectClone");

        // Trigger inspectClone via DELETE /v1/clones.
        const del = await call("DELETE", "/v1/clones", { rootSessionId: "tree-sec-2", repo: "app" });
        assert.equal(del.status, 200, JSON.stringify(del.body));

        assert.equal(fs.existsSync(subCleanMarker), false, "submodule filter.t.clean must NOT execute during inspectClone");
        assert.equal(fs.existsSync(subFsmonMarker), false, "submodule core.fsmonitor must NOT execute during inspectClone");
        assert.match(String(del.body.removal.inspectError ?? ""), /submodules not inspected/, "index with gitlink must report submodules not inspected");
    });

    it("3. appendManagedTransientExcludes refuses symlinks at .git/info/exclude and .git/info, leaves outside targets untouched, logs one line, and does not fail attach", async () => {
        const { call, events } = await startService();
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-c7-outside-3-")));
        cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));

        // 3a. .git/info/exclude is a symlink to an outside file -> outside file stays byte-equal.
        const outsideFile = path.join(outside, "target.txt");
        const originalBytes = Buffer.from("ORIGINAL_OUTSIDE_CONTENT\n", "utf8");
        fs.writeFileSync(outsideFile, originalBytes);

        const madeA = await call("POST", "/v1/clones", { rootSessionId: "tree-sec-3a", repo: "app" });
        assert.equal(madeA.status, 200, JSON.stringify(madeA.body));
        const excludeA = path.join(madeA.body.path, ".git", "info", "exclude");
        fs.rmSync(excludeA, { force: true });
        fs.symlinkSync(outsideFile, excludeA);

        const beforeLogsA = events.length;
        const pinA = await call("POST", "/v1/clones/describe-sandbox", {
            checkout: "sessions/tree-sec-3a/app",
            rootSessionId: "tree-sec-3a",
            sandboxId: "sb-sec-3a",
            owner: OWNER_ANA,
        });
        assert.equal(pinA.status, 200, `attach must not fail when .git/info/exclude is a symlink: ${JSON.stringify(pinA.body)}`);
        assert.deepEqual(fs.readFileSync(outsideFile), originalBytes, "outside file must be byte-equal after attach");
        const skipLogsA = events.slice(beforeLogsA).filter((e) => e.event === "clone.exclude.skipped");
        assert.equal(skipLogsA.length, 1, `expected 1 skip log line for symlinked exclude, got ${JSON.stringify(skipLogsA)}`);

        // 3b. .git/info is a symlink to an outside folder -> nothing is created inside outside folder.
        const outsideDir = path.join(outside, "outside-info-dir");
        fs.mkdirSync(outsideDir, { recursive: true });

        const madeB = await call("POST", "/v1/clones", { rootSessionId: "tree-sec-3b", repo: "app" });
        assert.equal(madeB.status, 200, JSON.stringify(madeB.body));
        const infoB = path.join(madeB.body.path, ".git", "info");
        fs.rmSync(infoB, { recursive: true, force: true });
        fs.symlinkSync(outsideDir, infoB);

        const beforeLogsB = events.length;
        const pinB = await call("POST", "/v1/clones/describe-sandbox", {
            checkout: "sessions/tree-sec-3b/app",
            rootSessionId: "tree-sec-3b",
            sandboxId: "sb-sec-3b",
            owner: OWNER_ANA,
        });
        assert.equal(pinB.status, 200, `attach must not fail when .git/info is a symlink: ${JSON.stringify(pinB.body)}`);
        assert.deepEqual(fs.readdirSync(outsideDir), [], "nothing may be created inside symlinked outside folder");
        const skipLogsB = events.slice(beforeLogsB).filter((e) => e.event === "clone.exclude.skipped");
        assert.equal(skipLogsB.length, 1, `expected 1 skip log line for symlinked info dir, got ${JSON.stringify(skipLogsB)}`);

        // 3c. Control: when .git/info/exclude is absent on a normal clone, O_EXCL creates a regular file with transient patterns.
        const madeC = await call("POST", "/v1/clones", { rootSessionId: "tree-sec-3c", repo: "app" });
        assert.equal(madeC.status, 200, JSON.stringify(madeC.body));
        const excludeC = path.join(madeC.body.path, ".git", "info", "exclude");
        fs.rmSync(excludeC, { force: true });
        const pinC = await call("POST", "/v1/clones/describe-sandbox", {
            checkout: "sessions/tree-sec-3c/app",
            rootSessionId: "tree-sec-3c",
            sandboxId: "sb-sec-3c",
            owner: OWNER_ANA,
        });
        assert.equal(pinC.status, 200, JSON.stringify(pinC.body));
        const stC = fs.lstatSync(excludeC);
        assert.equal(stC.isFile() && !stC.isSymbolicLink(), true, "created exclude must be a regular file");
        const textC = fs.readFileSync(excludeC, "utf8");
        for (const pat of DEFAULT_TRANSIENT_ENTRY_PATTERNS) {
            assert.ok(textC.includes(pat), `exclude must contain pattern ${pat}`);
        }
    });

    it("4. inspectClone reports inspectError (no fallback) on split index and unknown extensions, and passes only minimal env to every clone-side git call", async () => {
        const observedCloneCalls = [];
        const prevSecret = process.env.REPO_SERVICE_ADMIN_TOKEN;
        const prevCanary = process.env.C7_SERVICE_SECRET_CANARY;
        process.env.REPO_SERVICE_ADMIN_TOKEN = "super-secret-admin-token";
        process.env.C7_SERVICE_SECRET_CANARY = "must-not-reach-git";
        cleanups.push(() => {
            if (prevSecret === undefined) delete process.env.REPO_SERVICE_ADMIN_TOKEN;
            else process.env.REPO_SERVICE_ADMIN_TOKEN = prevSecret;
            if (prevCanary === undefined) delete process.env.C7_SERVICE_SECRET_CANARY;
            else process.env.C7_SERVICE_SECRET_CANARY = prevCanary;
        });

        let mirrorsDir = null;
        const { fx, call } = await startService({
            runGit: async (args, opts = {}) => {
                // Capture EVERY clone-side git call (not only those that pass opts.env),
                // excluding only mirror-only init/config/fetch/ls-remote/symbolic-ref calls.
                const isMirrorOnlyCall = args[0] === "init"
                    || (args[0] === "-C" && mirrorsDir !== null && String(args[1] ?? "").startsWith(mirrorsDir));
                if (!isMirrorOnlyCall) {
                    observedCloneCalls.push({
                        args: [...args],
                        hasExplicitEnv: Boolean(opts && Object.hasOwn(opts, "env") && opts.env && typeof opts.env === "object"),
                        env: opts?.env ? { ...opts.env } : null,
                    });
                }
                return git(args, { cwd: opts?.cwd, env: opts?.env });
            },
        });
        mirrorsDir = path.join(fx.root, "repos");
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-c7-outside-4-")));
        cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));

        // 4a. Unknown extension -> inspectError, and planted filter.t.clean does NOT run (no fallback).
        const madeExt = await call("POST", "/v1/clones", { rootSessionId: "tree-sec-4a", repo: "app" });
        assert.equal(madeExt.status, 200, JSON.stringify(madeExt.body));
        const extMarker = path.join(outside, "ext-fallback.txt");
        const extScript = makeMarkerScript(outside, "ext-clean.sh", extMarker, { passthroughStdin: true });
        await git(["-C", madeExt.body.path, "config", "filter.t.clean", extScript]);
        await git(["-C", madeExt.body.path, "config", "core.repositoryformatversion", "1"]);
        await git(["config", "--file", path.join(madeExt.body.path, ".git", "config"), "extensions.unknownFutureExt", "true"]);
        fs.writeFileSync(path.join(madeExt.body.path, ".gitattributes"), "* filter=t\n");

        const delExt = await call("DELETE", "/v1/clones", { rootSessionId: "tree-sec-4a", repo: "app" });
        assert.equal(delExt.status, 200, JSON.stringify(delExt.body));
        assert.ok(delExt.body.removal.inspectError, `expected inspectError for unknown extension, got ${JSON.stringify(delExt.body)}`);
        assert.equal(fs.existsSync(extMarker), false, "must NOT fall back to running git in clone dir on unknown extension");

        // 4b. Split index -> inspectError, and planted filter.t.clean does NOT run (no fallback).
        const madeSplit = await call("POST", "/v1/clones", { rootSessionId: "tree-sec-4b", repo: "app" });
        assert.equal(madeSplit.status, 200, JSON.stringify(madeSplit.body));
        const splitMarker = path.join(outside, "split-fallback.txt");
        const splitScript = makeMarkerScript(outside, "split-clean.sh", splitMarker, { passthroughStdin: true });
        await git(["-C", madeSplit.body.path, "update-index", "--split-index"]);
        await git(["-C", madeSplit.body.path, "config", "filter.t.clean", splitScript]);
        fs.writeFileSync(path.join(madeSplit.body.path, ".gitattributes"), "* filter=t\n");

        const delSplit = await call("DELETE", "/v1/clones", { rootSessionId: "tree-sec-4b", repo: "app" });
        assert.equal(delSplit.status, 200, JSON.stringify(delSplit.body));
        assert.ok(delSplit.body.removal.inspectError, `expected inspectError for split index, got ${JSON.stringify(delSplit.body)}`);
        assert.equal(fs.existsSync(splitMarker), false, "must NOT fall back to running git in clone dir on split index");

        // 4c. Verify minimal environment was explicitly passed to EVERY clone-side git call (and no service secrets leaked).
        assert.ok(observedCloneCalls.length > 0, "expected clone-side git calls to be observed");
        const allowedKeys = new Set([
            "PATH",
            "LANG",
            "HOME",
            "GIT_CONFIG_NOSYSTEM",
            "GIT_CONFIG_GLOBAL",
            "GIT_ATTR_NOSYSTEM",
            "GIT_TERMINAL_PROMPT",
        ]);
        for (const callInfo of observedCloneCalls) {
            assert.equal(
                callInfo.hasExplicitEnv,
                true,
                `clone-side git call missing explicit minimal env: git ${callInfo.args.join(" ")}`,
            );
            const keys = Object.keys(callInfo.env);
            for (const key of keys) {
                assert.ok(allowedKeys.has(key), `unexpected env var "${key}" passed to git ${callInfo.args.join(" ")}`);
            }
            assert.equal(callInfo.env.LANG, "C");
            assert.equal(callInfo.env.GIT_CONFIG_NOSYSTEM, "1");
            assert.equal(callInfo.env.GIT_CONFIG_GLOBAL, "/dev/null");
            assert.equal(callInfo.env.GIT_ATTR_NOSYSTEM, "1");
            assert.equal(callInfo.env.GIT_TERMINAL_PROMPT, "0");
            assert.ok(callInfo.env.HOME && callInfo.env.HOME !== process.env.HOME, "HOME must be a private directory");
            assert.equal(callInfo.env.REPO_SERVICE_ADMIN_TOKEN, undefined);
            assert.equal(callInfo.env.C7_SERVICE_SECRET_CANARY, undefined);
        }
    });

    it("5. published superproject with an ordinary edit only inside a tracked submodule is preserved on sandbox release", async () => {
        const { fx, call } = await startService();
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-c7-outside-5-")));
        cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));

        // Create a local submodule source repository.
        const subSrc = path.join(outside, "sub-src");
        fs.mkdirSync(subSrc, { recursive: true });
        await git(["init", "-q", subSrc]);
        fs.writeFileSync(path.join(subSrc, "sub.txt"), "initial\n");
        await git(["-C", subSrc, "add", "sub.txt"]);
        await git(["-C", subSrc, "commit", "-q", "-m", "init submodule"]);

        // Retain a named sandbox clone, add the submodule, and push the superproject branch
        // so the superproject itself is completely clean with 0 unpushed commits.
        const retained = await call("POST", "/v1/sandboxes/retain", {
            sandboxId: "sb-sub-preserve",
            owner: OWNER_ANA,
            repo: "app",
        });
        assert.equal(retained.status, 200, JSON.stringify(retained.body));
        const cloneDir = path.join(fx.root, retained.body.checkout);

        await git(["-C", cloneDir, "switch", "-q", "-c", "feat/with-sub"]);
        await git(["-C", cloneDir, "-c", "protocol.file.allow=always", "submodule", "-q", "add", subSrc, "sub"]);
        await git(["-C", cloneDir, "commit", "-q", "-m", "add submodule"]);
        await git(["-C", cloneDir, "push", "-q", "-u", "origin", "feat/with-sub"]);

        // Make an ordinary edit ONLY inside the tracked submodule; superproject itself remains published and clean.
        const subFile = path.join(cloneDir, "sub", "sub.txt");
        fs.appendFileSync(subFile, "unpublished-submodule-edit\n");

        const rel = await call("POST", "/v1/sandboxes/release", {
            sandboxId: "sb-sub-preserve",
            owner: OWNER_ANA,
            workspaceRef: retained.body.workspaceRef,
        });
        assert.equal(rel.status, 200, JSON.stringify(rel.body));
        assert.equal(rel.body.preserved, true, `sandbox with tracked submodule must be preserved on release: ${JSON.stringify(rel.body)}`);
        assert.match(
            String(rel.body.preservation?.inspectError ?? ""),
            /submodules not inspected/,
            `preservation must record submodules not inspected: ${JSON.stringify(rel.body)}`,
        );
        assert.equal(fs.existsSync(subFile), true, "preserved submodule file must still exist on disk");
        assert.ok(fs.readFileSync(subFile, "utf8").includes("unpublished-submodule-edit"), "submodule edit must be preserved");
    });

    it("6. valid split-index clone attaches and describes cleanly, while release still reports inspectError", async () => {
        const { fx, call } = await startService();

        // 6a. Session clone with split index attaches via /v1/clones/describe-sandbox.
        const made = await call("POST", "/v1/clones", { rootSessionId: "tree-sec-6a", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        await git(["-C", made.body.path, "update-index", "--split-index"]);

        const pin = await call("POST", "/v1/clones/describe-sandbox", {
            checkout: "sessions/tree-sec-6a/app",
            rootSessionId: "tree-sec-6a",
            sandboxId: "sb-split-6a",
            owner: OWNER_ANA,
        });
        assert.equal(pin.status, 200, `valid split-index clone must attach cleanly: ${JSON.stringify(pin.body)}`);
        assert.equal(pin.body.ok, true);
        assert.ok(pin.body.workspaceRef);

        // 6b. Named sandbox clone with split index describes and re-retains cleanly,
        // and release still treats split index as inspectError (preserving the sandbox).
        const retained = await call("POST", "/v1/sandboxes/retain", {
            sandboxId: "sb-split-6b",
            owner: OWNER_ANA,
            repo: "app",
        });
        assert.equal(retained.status, 200, JSON.stringify(retained.body));
        const sbDir = path.join(fx.root, retained.body.checkout);
        await git(["-C", sbDir, "update-index", "--split-index"]);

        const described = await call("POST", "/v1/sandboxes/describe", {
            sandboxId: "sb-split-6b",
            owner: OWNER_ANA,
            workspaceRef: retained.body.workspaceRef,
        });
        assert.equal(described.status, 200, `valid split-index sandbox must describe cleanly: ${JSON.stringify(described.body)}`);

        const reRetained = await call("POST", "/v1/sandboxes/retain", {
            sandboxId: "sb-split-6b",
            owner: OWNER_ANA,
            repo: "app",
        });
        assert.equal(reRetained.status, 200, `valid split-index sandbox must re-retain cleanly: ${JSON.stringify(reRetained.body)}`);

        const rel = await call("POST", "/v1/sandboxes/release", {
            sandboxId: "sb-split-6b",
            owner: OWNER_ANA,
            workspaceRef: retained.body.workspaceRef,
        });
        assert.equal(rel.status, 200, JSON.stringify(rel.body));
        assert.equal(rel.body.preserved, true, "split-index sandbox must still preserve on release with inspectError");
        assert.match(String(rel.body.preservation?.inspectError ?? ""), /split index/i);
    });

    it("7. inspectClone reports inspectError when clone objects/info/alternates names anything other than the service mirror objects", async () => {
        const { fx, call } = await startService();
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-c7-outside-7-")));
        cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
        const foreignObjects = path.join(outside, "foreign-objects");
        fs.mkdirSync(foreignObjects, { recursive: true });

        const retained = await call("POST", "/v1/sandboxes/retain", {
            sandboxId: "sb-bad-alt",
            owner: OWNER_ANA,
            repo: "app",
        });
        assert.equal(retained.status, 200, JSON.stringify(retained.body));
        const sbDir = path.join(fx.root, retained.body.checkout);
        const altPath = path.join(sbDir, ".git", "objects", "info", "alternates");
        const origAlt = fs.readFileSync(altPath, "utf8");
        fs.writeFileSync(altPath, `${origAlt.trim()}\n${foreignObjects}\n`);

        const rel = await call("POST", "/v1/sandboxes/release", {
            sandboxId: "sb-bad-alt",
            owner: OWNER_ANA,
            workspaceRef: retained.body.workspaceRef,
        });
        assert.equal(rel.status, 200, JSON.stringify(rel.body));
        assert.equal(rel.body.preserved, true, "tampered alternates must cause inspectError and preserve sandbox");
        assert.match(String(rel.body.preservation?.inspectError ?? ""), /alternates/i);
    });
});

describe("repo-service: clone inspection on a host other than Linux", () => {
    // A shell command and paths with "/" so a POSIX shell (Git for Windows' too) runs it.
    function markerCommand(dir, name, markerPath) {
        const portable = (p) => p.split(path.sep).join("/");
        const scriptPath = path.join(dir, name);
        fs.writeFileSync(scriptPath, ["#!/bin/sh", `printf 'RAN\\n' >> '${portable(markerPath)}'`, "cat", "exit 0", ""].join("\n"), { mode: 0o755 });
        return `sh '${portable(scriptPath)}'`;
    }

    // Spawns git with exactly the environment the service passes, nothing merged in.
    function gitWithExactEnv(args, { cwd, env }) {
        return new Promise((resolve, reject) => {
            execFile("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
                if (error) reject(new Error(`git ${args.join(" ")} failed: ${String(stderr || error.message).trim()}`));
                else resolve(String(stdout).trim());
            });
        });
    }

    function forceHostOtherThanLinux() {
        const platform = Object.getOwnPropertyDescriptor(process, "platform");
        const existsSync = fs.existsSync;
        Object.defineProperty(process, "platform", { value: "win32", configurable: true, enumerable: true, writable: false });
        fs.existsSync = (p) => (p === "/proc/self/fd" ? false : existsSync(p));
        return () => {
            fs.existsSync = existsSync;
            Object.defineProperty(process, "platform", platform);
        };
    }

    it("builds the same private git directory by path, so no command the clone's config names runs, and the facts stay right", async () => {
        const offLinuxCalls = [];
        let offLinux = false;
        let mirrorsDir = null;
        // On a Linux host the inspection's git runs with exactly the service's environment, so the
        // checks below cover the spawned process. Elsewhere the fixture environment is merged in.
        const exactEnv = process.platform === "linux";
        const { fx, call } = await startService({
            runGit: (args, opts = {}) => {
                const mirrorOnly = args[0] === "init" || (args[0] === "-C" && mirrorsDir !== null && String(args[1] ?? "").startsWith(mirrorsDir));
                if (offLinux && !mirrorOnly) offLinuxCalls.push({ args: [...args], env: opts.env ? { ...opts.env } : null });
                if (offLinux && exactEnv && opts.env) return gitWithExactEnv(args, opts);
                return git(args, { cwd: opts.cwd, env: opts.env });
            },
        });
        mirrorsDir = path.join(fx.root, "repos");
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-c8-off-linux-")));
        cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));

        const made = await call("POST", "/v1/clones", { rootSessionId: "tree-off-linux", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        const cloneDir = made.body.path;
        const [changedRel, touchedRel] = (await git(["-C", cloneDir, "ls-files"])).split("\n").filter(Boolean);
        assert.ok(touchedRel, "the fixture repo has at least two tracked files");
        await git(["-C", cloneDir, "switch", "-q", "-c", "work/off-linux"]);
        await git(["-C", cloneDir, "commit", "-q", "--allow-empty", "-m", "one unpushed commit"]);

        const cleanMarker = path.join(outside, "clean-ran.txt");
        const fsmonitorMarker = path.join(outside, "fsmonitor-ran.txt");
        const controlMarker = path.join(outside, "control-ran.txt");
        await git(["-C", cloneDir, "config", "filter.t.clean", markerCommand(outside, "clean.sh", cleanMarker)]);
        await git(["-C", cloneDir, "config", "core.fsmonitor", markerCommand(outside, "fsmonitor.sh", fsmonitorMarker)]);
        fs.writeFileSync(path.join(cloneDir, ".gitattributes"), "* filter=t\n");
        fs.appendFileSync(path.join(cloneDir, changedRel), "\nmodified-off-linux\n");
        // Same size, new time: git status must read this file's content, through any clean filter.
        const later = new Date(Date.now() + 60_000);
        fs.utimesSync(path.join(cloneDir, touchedRel), later, later);

        // Control: git status run in the clone itself runs the clean filter that its attributes name.
        const controlCommand = markerCommand(outside, "control.sh", controlMarker);
        await git(["-C", cloneDir, "--no-optional-locks", "-c", `filter.t.clean=${controlCommand}`, "-c", "core.fsmonitor=false", "status", "--porcelain"]);
        assert.equal(fs.existsSync(controlMarker), true, "control: git status in the clone runs its clean filter");

        // Another host: the platform is not Linux and /proc/self/fd is not there.
        const canary = process.env.C8_SERVICE_SECRET_CANARY;
        process.env.C8_SERVICE_SECRET_CANARY = "must-not-reach-git";
        const restoreHost = forceHostOtherThanLinux();
        offLinux = true;
        let del;
        try {
            del = await call("DELETE", "/v1/clones", { rootSessionId: "tree-off-linux", repo: "app" });
        } finally {
            offLinux = false;
            restoreHost();
            if (canary === undefined) delete process.env.C8_SERVICE_SECRET_CANARY;
            else process.env.C8_SERVICE_SECRET_CANARY = canary;
        }
        assert.equal(del.status, 200, JSON.stringify(del.body));
        assert.equal(fs.existsSync(cleanMarker), false, "the clone's clean filter must not run during inspection");
        assert.equal(fs.existsSync(fsmonitorMarker), false, "the clone's fsmonitor must not run during inspection");
        assert.equal(del.body.removal.inspectError, undefined, `unexpected inspectError: ${del.body.removal.inspectError}`);
        assert.equal(del.body.removal.branch, "work/off-linux");
        assert.equal(del.body.removal.dirty, true, "the modified tracked file still reads as dirty");
        assert.equal(del.body.removal.unpushedCommits, 1);
        assert.match(String(del.body.removal.head), /^[0-9a-f]{40}$/);

        // Every git call on the clone used the private git directory and only the minimal environment.
        assert.ok(offLinuxCalls.some(({ args }) => args.some((a) => a.startsWith("--git-dir="))), "the inspection ran git");
        const allowedKeys = new Set(["PATH", "LANG", "HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_ATTR_NOSYSTEM", "GIT_TERMINAL_PROMPT"]);
        for (const { args, env } of offLinuxCalls) {
            const what = `git ${args.join(" ")}`;
            assert.ok(env, `${what} must get an explicit environment`);
            for (const key of Object.keys(env)) assert.ok(allowedKeys.has(key), `unexpected env var "${key}" passed to ${what}`);
            assert.equal(env.GIT_CONFIG_NOSYSTEM, "1", what);
            assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null", what);
            assert.ok(env.HOME && env.HOME !== process.env.HOME, `${what} must get a private HOME`);
            assert.equal(env.C8_SERVICE_SECRET_CANARY, undefined, what);
            const gitDir = args.find((a) => a.startsWith("--git-dir="));
            if (gitDir) assert.ok(!gitDir.slice("--git-dir=".length).startsWith(cloneDir), `${what} must not use the clone's own .git`);
            assert.ok(!(args[0] === "-C" && String(args[1]).startsWith(cloneDir)), `${what} must not run in the clone`);
        }
    });

    it("never deletes a retained sandbox checkout on that inspection: the release keeps it as preserved work", { skip: process.platform !== "linux" && "retaining a sandbox checkout needs Linux" }, async () => {
        const { fx, call } = await startService();
        const retain = async (sandboxId) => {
            const retained = await call("POST", "/v1/sandboxes/retain", { sandboxId, owner: OWNER_ANA, repo: "app" });
            assert.equal(retained.status, 200, JSON.stringify(retained.body));
            return retained.body;
        };
        const release = (sandboxId, workspaceRef) => call("POST", "/v1/sandboxes/release", { sandboxId, owner: OWNER_ANA, workspaceRef });

        // Linux, unchanged: a clean retained checkout is deleted on release.
        const onLinux = await retain("sb-clean-linux");
        const linuxRelease = await release("sb-clean-linux", onLinux.workspaceRef);
        assert.equal(linuxRelease.status, 200, JSON.stringify(linuxRelease.body));
        assert.equal(linuxRelease.body.preserved, false, JSON.stringify(linuxRelease.body));
        assert.equal(fs.existsSync(path.join(fx.root, onLinux.checkout)), false, "Linux deletes a clean retained checkout");

        // Another host: the same kind of clean checkout is kept, with its record.
        const offLinux = await retain("sb-clean-off-linux");
        const restoreHost = forceHostOtherThanLinux();
        let rel;
        try {
            rel = await release("sb-clean-off-linux", offLinux.workspaceRef);
        } finally {
            restoreHost();
        }
        assert.equal(rel.status, 200, JSON.stringify(rel.body));
        assert.equal(rel.body.released, true);
        assert.equal(rel.body.preserved, true, "a clean checkout is kept off Linux");
        assert.match(String(rel.body.preservation?.inspectError ?? ""), /host other than Linux/);
        assert.equal(rel.body.preservation.checkout, offLinux.checkout);
        assert.equal(rel.body.preservation.workspaceRef, offLinux.workspaceRef);
        assert.equal(rel.body.preservation.checkoutRef, offLinux.checkoutRef);
        assert.equal(fs.existsSync(path.join(fx.root, offLinux.checkout, ".git")), true, "the checkout stays on disk");

        // The record stays: a repeated release answers from it.
        const again = await release("sb-clean-off-linux", offLinux.workspaceRef);
        assert.equal(again.status, 200, JSON.stringify(again.body));
        assert.equal(again.body.released, false);
        assert.equal(again.body.preserved, true);
        assert.equal(again.body.preservation?.checkout, offLinux.checkout);
        assert.equal(fs.existsSync(path.join(fx.root, offLinux.checkout, ".git")), true);
    });

    it("never takes over a folder that is already at the checkout path, and makes no reservation for it", { skip: process.platform !== "linux" && "making a reservation needs Linux" }, async () => {
        const hostToken = "c8-host-token";
        const { fx, service, call } = await startService({ hostToken });
        const post = (pathname, body) => call("POST", pathname, body, { authorization: `Bearer ${hostToken}` });
        const plant = (sandboxId, file) => {
            const dir = path.join(fx.root, "sandboxes", sandboxId, "app");
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, file), "keep\n");
            return path.join(dir, file);
        };
        const noReservation = (what, sandboxId) => {
            assert.equal(service.state().sandboxes[sandboxId], undefined, `${what}: no reservation`);
            assert.equal(service.state().closedSandboxes[sandboxId], undefined, `${what}: no closed record`);
        };

        // Linux: a folder already at the checkout path (on a case-insensitive file system, another
        // sandbox's checkout can answer to the name) is refused before any reservation claims it.
        const otherWork = plant("sb-found", "other-sandbox-work.txt");
        const refused = await post("/v1/sandboxes/retain", { sandboxId: "sb-found", owner: OWNER_ANA, repo: "app" });
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.equal(refused.body.error?.code, "CHECKOUT_EXISTS");
        noReservation("Linux", "sb-found");

        // Another host: refused before any check of the folder, with no reservation and no folder.
        const restoreHost = forceHostOtherThanLinux();
        let retried, fresh;
        try {
            retried = await post("/v1/sandboxes/retain", { sandboxId: "sb-found", owner: OWNER_ANA, repo: "app" });
            fresh = await post("/v1/sandboxes/retain", { sandboxId: "sb-fresh", owner: OWNER_ANA, repo: "app" });
        } finally {
            restoreHost();
        }
        for (const [what, answer] of [["retain again", retried], ["new retain", fresh]]) {
            assert.equal(answer.status, 409, `${what}: ${JSON.stringify(answer.body)}`);
            assert.equal(answer.body.error?.code, "WORKSPACE_UNSUPPORTED", what);
        }
        noReservation("another host", "sb-found");
        noReservation("another host", "sb-fresh");
        assert.equal(fs.existsSync(path.join(fx.root, "sandboxes", "sb-fresh")), false, "and no folder");
        assert.equal(fs.readFileSync(otherWork, "utf8"), "keep\n", "the folder found there is not deleted");

        // Back on Linux the refused name is free, and the occupied one stays refused.
        const linuxRetain = await post("/v1/sandboxes/retain", { sandboxId: "sb-fresh", owner: OWNER_ANA, repo: "app" });
        assert.equal(linuxRetain.status, 200, JSON.stringify(linuxRetain.body));
        assert.equal((await post("/v1/sandboxes/retain", { sandboxId: "sb-found", owner: OWNER_ANA, repo: "app" })).body.error?.code, "CHECKOUT_EXISTS");
        assert.equal(fs.readFileSync(otherWork, "utf8"), "keep\n");
    });
});

describe("repo-service: one gate before any sandbox checkout is deleted or reused", () => {
    const linux = process.platform !== "linux" && "making a sandbox checkout needs Linux";
    const hostToken = "c8-gate-host-token";
    const auth = { authorization: `Bearer ${hostToken}` };
    const probeName = /^\.ps-case-probe-[0-9a-f]+$/i;

    async function startOn(fx, extra = {}) {
        const service = createRepoService({ root: fx.root, rootName: "fx", repos: { app: { remote: fx.remote } }, idleCloneMs: 0, log: () => {}, hostToken, ...extra });
        const url = await service.listen();
        const post = async (pathname, body) => {
            const res = await fetch(new URL(pathname, url), { method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(body) });
            return { status: res.status, body: await res.json() };
        };
        const call = async (method, pathname, body) => {
            const res = await fetch(new URL(pathname, url), { method, headers: { "content-type": "application/json", ...auth }, body: body === undefined ? undefined : JSON.stringify(body) });
            return { status: res.status, body: await res.json() };
        };
        return { service, post, call, close: () => service.close() };
    }
    async function fixture() {
        const fx = await createGitFixture();
        cleanups.push(() => fx.cleanup());
        return fx;
    }
    const retain = (svc, sandboxId) => svc.post("/v1/sandboxes/retain", { sandboxId, owner: OWNER_ANA, repo: "app" });
    const release = (svc, sandboxId, workspaceRef) => svc.post("/v1/sandboxes/release", workspaceRef
        ? { sandboxId, owner: OWNER_ANA, workspaceRef }
        : { sandboxId, owner: OWNER_ANA, reconcile: true });
    const discard = (svc, sandboxId) => svc.post("/v1/sandboxes/preserved/discard", { sandboxId, owner: OWNER_ANA, confirmDiscard: true });

    // The probe's lookup of its uppercase name. A folder that ignores case resolves it to the
    // lowercase entry; the builder has no such file system, so only that lookup is stubbed.
    function stubUppercaseLookup(answer) {
        const lstatSync = fs.lstatSync;
        fs.lstatSync = (p, ...rest) => {
            const name = typeof p === "string" ? path.basename(p) : "";
            if (probeName.test(name) && name === name.toUpperCase()) return answer(p, lstatSync);
            return lstatSync(p, ...rest);
        };
        return () => { fs.lstatSync = lstatSync; };
    }
    const ignoringCase = () => stubUppercaseLookup((p, lstatSync) => lstatSync(path.join(path.dirname(p), path.basename(p).toLowerCase())));
    const failingLookup = () => stubUppercaseLookup(() => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
    function forceWin32() {
        const platform = Object.getOwnPropertyDescriptor(process, "platform");
        const existsSync = fs.existsSync;
        Object.defineProperty(process, "platform", { value: "win32", configurable: true, enumerable: true, writable: false });
        fs.existsSync = (p) => (p === "/proc/self/fd" ? false : existsSync(p));
        return () => {
            fs.existsSync = existsSync;
            Object.defineProperty(process, "platform", platform);
        };
    }
    async function under(restore, fn) {
        try {
            return await fn();
        } finally {
            restore();
        }
    }
    const isClone = (args) => args[0] === "clone" || (args[0] === "-C" && args[2] === "clone");
    // Git for the service: a clone fails part way, after writing into its folder, while state.fail is set.
    const cloneThatFails = (state) => async (args, opts = {}) => {
        if (isClone(args) && state.fail) {
            fs.writeFileSync(path.join(args[1], "partial.txt"), "partial\n");
            throw new Error("clone failed part way");
        }
        return git(args, { cwd: opts.cwd, env: opts.env });
    };
    // An unfinished reservation, as a failed clone leaves it: "preparing", with its staging folder recorded.
    const leaveUnfinished = async (fx, svc, sandboxId) => {
        const failed = await retain(svc, sandboxId);
        assert.notEqual(failed.status, 200, JSON.stringify(failed.body));
        const record = svc.service.state().sandboxes[sandboxId];
        assert.equal(record?.status, "preparing");
        assert.ok(record.staging?.name, "the record names the staging folder it made");
        return path.join(fx.root, "sandboxes", sandboxId, record.staging.name, "partial.txt");
    };

    it("release of a retained checkout keeps it as preserved work, with its refs and without inspecting it, when the gate fails", { skip: linux }, async () => {
        const fx = await fixture();
        const svc = await startOn(fx);
        cleanups.push(svc.close);

        const kept = async (why, sandboxId, restore, reason) => {
            const made = await retain(svc, sandboxId);
            assert.equal(made.status, 200, JSON.stringify(made.body));
            const rel = await under(restore(), () => release(svc, sandboxId, made.body.workspaceRef));
            assert.equal(rel.status, 200, `${why}: ${JSON.stringify(rel.body)}`);
            assert.equal(rel.body.preserved, true, why);
            assert.match(String(rel.body.preservation?.inspectError), reason, why);
            assert.equal(rel.body.preservation.head, undefined, `${why}: not inspected`);
            assert.equal(rel.body.preservation.checkoutRef, made.body.checkoutRef, `${why}: refs kept`);
            assert.equal(rel.body.preservation.sourceRef, made.body.sourceRef, `${why}: refs kept`);
            assert.ok(svc.service.state().refs.byId[made.body.checkoutRef], `${why}: the checkout ref is not revoked`);
            assert.equal(fs.existsSync(path.join(fx.root, made.body.checkout, ".git")), true, `${why}: the checkout is kept`);
            const again = await release(svc, sandboxId, made.body.workspaceRef);
            assert.equal(again.body.preserved, true, `${why}: the record stays`);
        };
        await kept("ignores case", "sb-rel-case", ignoringCase, /not inspected: names that differ only in case/);
        await kept("failed lookup", "sb-rel-lookup", failingLookup, /not inspected: case sensitivity cannot be checked: EACCES/);
        await kept("Windows and ignores case", "sb-rel-win", () => {
            const restoreCase = ignoringCase();
            const restoreHost = forceWin32();
            return () => { restoreHost(); restoreCase(); };
        }, /host other than Linux/);

        // Linux, unchanged: a clean retained checkout is deleted.
        const made = await retain(svc, "sb-rel-linux");
        const rel = await release(svc, "sb-rel-linux", made.body.workspaceRef);
        assert.equal(rel.body.preserved, false, JSON.stringify(rel.body));
        assert.equal(fs.existsSync(path.join(fx.root, made.body.checkout)), false);
    });

    it("release of an unfinished reservation deletes nothing when the gate fails", { skip: linux }, async () => {
        const fx = await fixture();
        const svc = await startOn(fx, { runGit: cloneThatFails({ fail: true }) });
        cleanups.push(svc.close);

        const file = await leaveUnfinished(fx, svc, "sb-unf");
        for (const [why, restore] of [["ignores case", ignoringCase], ["failed lookup", failingLookup], ["Windows", forceWin32]]) {
            const refused = await under(restore(), () => release(svc, "sb-unf"));
            assert.equal(refused.status, 409, `${why}: ${JSON.stringify(refused.body)}`);
            assert.equal(refused.body.error?.code, "WORKSPACE_UNSUPPORTED", why);
            assert.equal(fs.readFileSync(file, "utf8"), "partial\n", `${why}: the folder is kept`);
            assert.equal(svc.service.state().sandboxes["sb-unf"]?.status, "preparing", `${why}: the reservation is kept`);
        }

        // Linux, unchanged: the leftover goes and the reservation closes.
        const done = await release(svc, "sb-unf");
        assert.equal(done.status, 200, JSON.stringify(done.body));
        assert.equal(fs.existsSync(file), false);
        assert.equal(svc.service.state().sandboxes["sb-unf"], undefined);
    });

    it("a retain admits, retries or reconciles a checkout only through the gate's host, path and case checks", { skip: linux }, async () => {
        const fx = await fixture();
        const clone = { fail: false };
        const svc = await startOn(fx, { runGit: cloneThatFails(clone) });
        cleanups.push(svc.close);
        const retained = await retain(svc, "sb-adm-kept");
        assert.equal(retained.status, 200, JSON.stringify(retained.body));
        clone.fail = true;
        const partial = await leaveUnfinished(fx, svc, "sb-adm-prep");
        clone.fail = false;

        for (const [why, restore, reason] of [
            ["ignores case", ignoringCase, /names that differ only in case/],
            ["failed lookup", failingLookup, /cannot be checked: EACCES/],
        ]) {
            const answers = await under(restore(), async () => [await retain(svc, "sb-adm-new"), await retain(svc, "sb-adm-prep")]);
            for (const answer of answers) {
                assert.equal(answer.status, 409, `${why}: ${JSON.stringify(answer.body)}`);
                assert.equal(answer.body.error?.code, "WORKSPACE_UNSUPPORTED", why);
                assert.match(String(answer.body.error?.message), reason, why);
            }
            assert.equal(svc.service.state().sandboxes["sb-adm-new"], undefined, `${why}: no new reservation`);
            assert.equal(fs.existsSync(path.join(fx.root, "sandboxes", "sb-adm-new")), false, `${why}: no new folder`);
            assert.equal(svc.service.state().sandboxes["sb-adm-prep"]?.status, "preparing", `${why}: the reservation is kept`);
            assert.equal(fs.readFileSync(partial, "utf8"), "partial\n", `${why}: its folder is kept`);
        }

        // A probe entry that cannot be made refuses too; ordinary session clones are not checked.
        const mkdirSync = fs.mkdirSync;
        fs.mkdirSync = (p, ...rest) => {
            if (typeof p === "string" && probeName.test(path.basename(p))) throw Object.assign(new Error("denied"), { code: "EACCES" });
            return mkdirSync(p, ...rest);
        };
        let refused;
        let sessionClone;
        try {
            refused = await retain(svc, "sb-adm-new");
            sessionClone = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-gate", repo: "app" });
        } finally {
            fs.mkdirSync = mkdirSync;
        }
        assert.equal(refused.body.error?.code, "WORKSPACE_UNSUPPORTED", JSON.stringify(refused.body));
        assert.equal(sessionClone.status, 200, JSON.stringify(sessionClone.body));
        assert.equal((await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-gate", repo: "app" })).status, 200);

        // Linux, unchanged: the reconcile removes what the failed clone left and makes the clone.
        const reconciled = await retain(svc, "sb-adm-prep");
        assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
        assert.equal(fs.existsSync(partial), false);
        assert.equal(fs.existsSync(path.join(fx.root, reconciled.body.checkout, ".git")), true);
        const dirs = [fx.root, path.join(fx.root, "sandboxes"), path.join(fx.root, "sandboxes", "sb-adm-kept")];
        assert.deepEqual(dirs.flatMap((dir) => fs.readdirSync(dir).filter((name) => probeName.test(name))), [], "the probe leaves nothing behind");
    });

    it("explicit discard deletes only through the gate and otherwise keeps the record for an operator", { skip: linux }, async () => {
        const fx = await fixture();
        const svc = await startOn(fx);
        cleanups.push(svc.close);
        const preserve = async (sandboxId) => {
            const made = await retain(svc, sandboxId);
            fs.writeFileSync(path.join(fx.root, made.body.checkout, "unsaved.txt"), "work\n");
            const rel = await release(svc, sandboxId, made.body.workspaceRef);
            assert.equal(rel.body.preserved, true, JSON.stringify(rel.body));
            return made.body.checkout;
        };

        const checkout = await preserve("sb-dis");
        for (const [why, restore] of [["ignores case", ignoringCase], ["failed lookup", failingLookup], ["Windows", forceWin32]]) {
            const refused = await under(restore(), () => discard(svc, "sb-dis"));
            assert.equal(refused.status, 409, `${why}: ${JSON.stringify(refused.body)}`);
            assert.equal(refused.body.error?.code, "WORKSPACE_UNSUPPORTED", why);
            assert.match(String(refused.body.error?.message), /operator must recover it/, why);
            assert.equal(fs.readFileSync(path.join(fx.root, checkout, "unsaved.txt"), "utf8"), "work\n", `${why}: nothing deleted`);
            assert.ok(svc.service.state().preservedSandboxes["sb-dis"], `${why}: the record is kept`);
        }

        // Linux, unchanged: the owner's confirmed discard deletes the folder.
        const done = await discard(svc, "sb-dis");
        assert.equal(done.status, 200, JSON.stringify(done.body));
        assert.equal(fs.existsSync(path.join(fx.root, checkout)), false);
        assert.equal(svc.service.state().preservedSandboxes["sb-dis"], undefined);
    });

    it("records that share one folder (a legacy alias) neither reuse nor delete it", { skip: linux }, async () => {
        const fx = await fixture();
        const stateFile = path.join(fx.root, "..", `state-${path.basename(fx.root)}.json`);
        cleanups.push(() => fs.rmSync(stateFile, { force: true }));
        const first = await startOn(fx, { stateFile });
        const owned = await retain(first, "sb-one");
        assert.equal(owned.status, 200, JSON.stringify(owned.body));
        const marker = path.join(fx.root, owned.body.checkout, "keep-me.txt");
        fs.writeFileSync(marker, "mine\n");
        await first.close();

        // As a case-insensitive file system once allowed: two more records reach the same folder.
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        const base = { owner: OWNER_ANA, repo: "app", checkout: owned.body.checkout, workingRelativePath: "", folderSpecs: null, createdAt: Date.now(), updatedAt: Date.now() };
        saved.sandboxes["sb-two"] = { ...base, sandboxId: "sb-two", workspaceRef: "wsref-alias-two", generation: "gen-alias-two", status: "preparing" };
        saved.preservedSandboxes["sb-dup"] = { ...base, sandboxId: "sb-dup", workspaceRef: "wsref-alias-dup", generation: "gen-alias-dup", preservedAt: new Date().toISOString(), dirty: true, unpushedCommits: 0 };
        fs.writeFileSync(stateFile, JSON.stringify(saved));

        const svc = await startOn(fx, { stateFile });
        cleanups.push(svc.close);
        const reuse = await retain(svc, "sb-two");
        assert.equal(reuse.status, 409, JSON.stringify(reuse.body));
        assert.equal(reuse.body.error?.code, "WORKSPACE_UNSUPPORTED");
        assert.match(String(reuse.body.error?.message), /may hold the same folder/);
        assert.equal(svc.service.state().sandboxes["sb-two"]?.status, "preparing", "the alias is not reused");

        const dropped = await discard(svc, "sb-dup");
        assert.equal(dropped.status, 409, JSON.stringify(dropped.body));
        assert.match(String(dropped.body.error?.message), /may hold the same folder.*operator must recover it/);
        assert.ok(svc.service.state().preservedSandboxes["sb-dup"], "the alias record is kept");

        const ownerRelease = await release(svc, "sb-one", owned.body.workspaceRef);
        assert.equal(ownerRelease.status, 200, JSON.stringify(ownerRelease.body));
        assert.equal(ownerRelease.body.preserved, true, "while another record holds the folder, even its first owner keeps it");
        assert.match(String(ownerRelease.body.preservation?.inspectError), /may hold the same folder/);
        assert.equal(fs.readFileSync(marker, "utf8"), "mine\n", "the shared folder is never deleted");
    });

    it("never writes through a link on the checkout path", { skip: linux }, async () => {
        const fx = await fixture();
        const svc = await startOn(fx);
        cleanups.push(svc.close);
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-c8-gate-outside-")));
        cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
        const probed = [];
        const mkdirSync = fs.mkdirSync;
        fs.mkdirSync = (p, ...rest) => {
            if (typeof p === "string" && probeName.test(path.basename(p))) probed.push(fs.readlinkSync(path.dirname(p)));
            return mkdirSync(p, ...rest);
        };
        try {
            await linkCase();
        } finally {
            fs.mkdirSync = mkdirSync;
        }
        assert.deepEqual(probed.filter((dir) => dir.startsWith(outside)), [], "no probe entry is made outside the root");
        assert.ok(probed.length > 0, "the first retain did probe, inside the root");

        async function linkCase() {
            // A retained sandbox whose own folder is then swapped for a link to a folder outside the root.
            const made = await retain(svc, "sb-link");
            assert.equal(made.status, 200, JSON.stringify(made.body));
            const sandboxDir = path.join(fx.root, "sandboxes", "sb-link");
            fs.renameSync(sandboxDir, path.join(outside, "sb-link"));
            fs.symlinkSync(path.join(outside, "sb-link"), sandboxDir);
            const rel = await release(svc, "sb-link", made.body.workspaceRef);
            assert.equal(rel.status, 200, JSON.stringify(rel.body));
            assert.equal(rel.body.preserved, true, "a retained checkout behind a link is kept as preserved work");
            assert.match(String(rel.body.preservation?.inspectError), /not inspected: a link or a file is on the checkout path/);
            assert.equal(rel.body.preservation.checkoutRef, made.body.checkoutRef, "its refs are kept");
            const resolvedAfter = await svc.post("/v1/refs/resolve", { refs: [made.body.checkoutRef] });
            assert.deepEqual(resolvedAfter.body.missing, [made.body.checkoutRef], "and do not resolve");
            assert.equal(fs.existsSync(path.join(outside, "sb-link", "app", ".git")), true, "nothing outside the root is deleted");

            // A new sandbox's folder that is a link, then the sandboxes folder itself as a link.
            fs.mkdirSync(path.join(outside, "elsewhere"));
            fs.symlinkSync(path.join(outside, "elsewhere"), path.join(fx.root, "sandboxes", "sb-link2"));
            const viaLink = await retain(svc, "sb-link2");
            assert.equal(viaLink.status, 409, JSON.stringify(viaLink.body));
            assert.equal(viaLink.body.error?.code, "WORKSPACE_UNSUPPORTED");
            fs.renameSync(path.join(fx.root, "sandboxes"), path.join(outside, "sandboxes"));
            fs.symlinkSync(path.join(outside, "sandboxes"), path.join(fx.root, "sandboxes"));
            const viaRootLink = await retain(svc, "sb-link3");
            assert.equal(viaRootLink.status, 409, JSON.stringify(viaRootLink.body));
            assert.equal(viaRootLink.body.error?.code, "WORKSPACE_UNSUPPORTED");

            assert.equal(svc.service.state().sandboxes["sb-link2"], undefined);
            assert.equal(svc.service.state().sandboxes["sb-link3"], undefined);
            assert.deepEqual(fs.readdirSync(path.join(outside, "elsewhere")), [], "nothing is made through the link");
        }
    });

    const OWNER_BOB = { provider: "idp", subject: "user-bob", email: "bob@example.invalid", displayName: "Bob" };
    const until = async (check, what) => {
        for (let i = 0; i < 400; i += 1) {
            if (check()) return;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`timed out waiting for ${what}`);
    };
    const heldInside = (dir) => fs.readdirSync("/proc/self/fd").filter((fd) => {
        try {
            return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(dir);
        } catch {
            return false;
        }
    }).length;

    it("a release queued behind a retain acts on what the retain left, not on what it saw first", { skip: linux }, async () => {
        const fx = await fixture();
        let slow = true;
        let clones = 0;
        const svc = await startOn(fx, {
            runGit: async (args, opts = {}) => {
                if (isClone(args)) {
                    clones += 1;
                    if (slow) await new Promise((resolve) => setTimeout(resolve, 400));
                }
                return git(args, { cwd: opts.cwd, env: opts.env });
            },
        });
        cleanups.push(svc.close);

        for (const [why, sandboxId, retainBody, releaseBody] of [
            ["host reconcile", "sb-race-host", {}, {}],
            ["reservation key", "sb-race-key", { reservationKey: "race-key-1" }, { reservationKey: "race-key-1" }],
        ]) {
            const made = svc.post("/v1/sandboxes/retain", { sandboxId, owner: OWNER_ANA, repo: "app", ...retainBody });
            await until(() => svc.service.state().sandboxes[sandboxId]?.status === "preparing", `${why}: the reservation`);
            const released = svc.post("/v1/sandboxes/release", { sandboxId, owner: OWNER_ANA, reconcile: true, ...releaseBody });
            const [retained, refused] = await Promise.all([made, released]);
            assert.equal(retained.status, 200, `${why}: ${JSON.stringify(retained.body)}`);
            assert.equal(refused.status, 409, `${why}: ${JSON.stringify(refused.body)}`);
            assert.equal(refused.body.error?.code, "WORKSPACE_MISMATCH", why);
            assert.equal(svc.service.state().sandboxes[sandboxId]?.status, "retained", `${why}: still retained`);
            assert.equal(fs.existsSync(path.join(fx.root, retained.body.checkout, ".git")), true, `${why}: the checkout is kept`);
        }

        // A retain queued behind a retain of the same sandbox finds it retained and makes nothing new.
        clones = 0;
        const first = svc.post("/v1/sandboxes/retain", { sandboxId: "sb-race-twice", owner: OWNER_ANA, repo: "app" });
        await until(() => svc.service.state().sandboxes["sb-race-twice"]?.status === "preparing", "the reservation");
        const second = svc.post("/v1/sandboxes/retain", { sandboxId: "sb-race-twice", owner: OWNER_ANA, repo: "app" });
        const [one, two] = await Promise.all([first, second]);
        assert.equal(one.status, 200, JSON.stringify(one.body));
        assert.equal(two.status, 200, JSON.stringify(two.body));
        assert.equal(two.body.workspaceRef, one.body.workspaceRef);
        assert.equal(two.body.checkoutRef, one.body.checkoutRef);
        assert.equal(clones, 1, "one clone");
        slow = false;

        // Two overlapping releases: the second answers from what the first did.
        fs.writeFileSync(path.join(fx.root, one.body.checkout, "unsaved.txt"), "work\n");
        const [a, b] = await Promise.all([
            release(svc, "sb-race-twice", one.body.workspaceRef),
            release(svc, "sb-race-twice", one.body.workspaceRef),
        ]);
        const [firstAnswer, secondAnswer] = a.body.released ? [a, b] : [b, a];
        assert.equal(firstAnswer.body.released, true, JSON.stringify(firstAnswer.body));
        assert.equal(firstAnswer.body.preserved, true);
        assert.equal(secondAnswer.status, 200, JSON.stringify(secondAnswer.body));
        assert.equal(secondAnswer.body.released, false);
        assert.equal(secondAnswer.body.preserved, true, "the second release reports the preservation too");
        assert.equal(secondAnswer.body.preservation?.checkout, one.body.checkout);
        assert.equal(fs.readFileSync(path.join(fx.root, one.body.checkout, "unsaved.txt"), "utf8"), "work\n");
    });

    it("a named clone that fails removes nothing it did not make, and never reuses or deletes a folder it did not make", { skip: linux }, async () => {
        const fx = await fixture();
        let failClone = true;
        const svc = await startOn(fx, {
            runGit: async (args, opts = {}) => {
                if (isClone(args) && failClone) {
                    // The clone writes into its staging folder; another directory turns up at the
                    // checkout path; then the clone fails.
                    fs.writeFileSync(path.join(args[1], "partial.txt"), "partial\n");
                    const target = path.join(fx.root, "sandboxes", "sb-fail", "app");
                    fs.mkdirSync(target, { recursive: true });
                    fs.writeFileSync(path.join(target, "someone-elses.txt"), "keep\n");
                    throw new Error("clone failed after a folder appeared");
                }
                return git(args, { cwd: opts.cwd, env: opts.env });
            },
        });
        cleanups.push(svc.close);
        const failed = await retain(svc, "sb-fail");
        assert.notEqual(failed.status, 200, JSON.stringify(failed.body));
        const other = path.join(fx.root, "sandboxes", "sb-fail", "app", "someone-elses.txt");
        assert.equal(fs.readFileSync(other, "utf8"), "keep\n", "the failed clone removes nothing");
        const record = svc.service.state().sandboxes["sb-fail"];
        assert.equal(record?.status, "preparing", "the reservation stays for the reconcile");
        const staging = path.join(fx.root, "sandboxes", "sb-fail", record.staging.name);
        assert.equal(fs.readFileSync(path.join(staging, "partial.txt"), "utf8"), "partial\n");

        // The reconcile removes only its own staging folder; the folder it did not make is neither
        // reused nor deleted, and an operator must recover it. A reconcile release does the same.
        failClone = false;
        const reconcile = await retain(svc, "sb-fail");
        assert.equal(reconcile.status, 409, JSON.stringify(reconcile.body));
        assert.equal(reconcile.body.error?.code, "CHECKOUT_EXISTS");
        assert.match(String(reconcile.body.error?.message), /operator must recover it/);
        assert.equal(fs.existsSync(staging), false, "its own staging folder is removed");
        const released = await release(svc, "sb-fail");
        assert.equal(released.status, 409, JSON.stringify(released.body));
        assert.equal(released.body.error?.code, "CHECKOUT_EXISTS");
        assert.equal(fs.readFileSync(other, "utf8"), "keep\n", "the folder it did not make is kept");
        assert.equal(svc.service.state().sandboxes["sb-fail"]?.status, "preparing", "and so is the reservation");

        // After an operator removes it, the reconcile makes the checkout.
        fs.rmSync(path.join(fx.root, "sandboxes", "sb-fail", "app"), { recursive: true });
        const reconciled = await retain(svc, "sb-fail");
        assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
        assert.equal(fs.existsSync(path.join(fx.root, reconciled.body.checkout, ".git")), true);
        assert.deepEqual(fs.readdirSync(path.join(fx.root, "sandboxes", "sb-fail")), ["app"], "nothing else is left");
    });

    it("never names another sandbox, refuses when another claim cannot be read, and closes every descriptor", { skip: linux }, async () => {
        const fx = await fixture();
        const stateFile = path.join(fx.root, "..", `state-${path.basename(fx.root)}.json`);
        cleanups.push(() => fs.rmSync(stateFile, { force: true }));
        const first = await startOn(fx, { stateFile });
        const secret = await first.post("/v1/sandboxes/retain", { sandboxId: "sb-ana-secret", owner: OWNER_ANA, repo: "app" });
        assert.equal(secret.status, 200, JSON.stringify(secret.body));
        await first.close();
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        saved.preservedSandboxes["sb-bob"] = {
            sandboxId: "sb-bob", owner: OWNER_BOB, repo: "app", checkout: secret.body.checkout, workspaceRef: "wsref-bob",
            generation: "gen-bob", preservedAt: new Date().toISOString(), dirty: true, unpushedCommits: 0,
        };
        fs.writeFileSync(stateFile, JSON.stringify(saved));
        const svc = await startOn(fx, { stateFile });
        cleanups.push(svc.close);

        // Cross owner: Bob's refusal and Ana's preserved record name no other sandbox.
        const bob = await svc.post("/v1/sandboxes/preserved/discard", { sandboxId: "sb-bob", owner: OWNER_BOB, confirmDiscard: true });
        assert.equal(bob.status, 409, JSON.stringify(bob.body));
        assert.doesNotMatch(JSON.stringify(bob.body), /sb-ana-secret/);
        assert.match(String(bob.body.error?.message), /another sandbox record may hold the same folder/);
        const ana = await svc.post("/v1/sandboxes/release", { sandboxId: "sb-ana-secret", owner: OWNER_ANA, workspaceRef: secret.body.workspaceRef });
        assert.equal(ana.body.preserved, true, JSON.stringify(ana.body));
        assert.doesNotMatch(JSON.stringify(ana.body), /sb-bob/);
        assert.equal(heldInside(fx.root), 0, "no descriptor into the root stays open");

        // Another claim whose identity cannot be read refuses the gate instead of failing the call.
        const clean = await retain(svc, "sb-clean");
        const blocked = await retain(svc, "sb-blocked");
        const blockedDir = path.join(fx.root, blocked.body.checkout);
        const fstatSync = fs.fstatSync;
        fs.fstatSync = (fd, ...rest) => {
            let where = "";
            try { where = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { /* not a descriptor path */ }
            if (where === blockedDir) throw Object.assign(new Error("I/O error"), { code: "EIO" });
            return fstatSync(fd, ...rest);
        };
        let rel;
        try {
            rel = await release(svc, "sb-clean", clean.body.workspaceRef);
        } finally {
            fs.fstatSync = fstatSync;
        }
        assert.equal(rel.status, 200, JSON.stringify(rel.body));
        assert.equal(rel.body.preserved, true, "kept, since another claim could not be read");
        assert.match(String(rel.body.preservation?.inspectError), /another sandbox record may hold the same folder/);
        assert.doesNotMatch(JSON.stringify(rel.body), /sb-blocked/);
        assert.equal(fs.existsSync(path.join(fx.root, clean.body.checkout, ".git")), true);
        assert.equal(heldInside(fx.root), 0, "no descriptor into the root stays open");
    });

    it("runs git for a named checkout only in the held folder, never by its path", { skip: linux }, async () => {
        const fx = await fixture();
        const calls = [];
        const svc = await startOn(fx, {
            runGit: async (args, opts = {}) => {
                calls.push(args);
                return git(args, { cwd: opts.cwd, env: opts.env });
            },
        });
        cleanups.push(svc.close);
        const made = await retain(svc, "sb-bound");
        assert.equal(made.status, 200, JSON.stringify(made.body));
        const checkoutDir = path.join(fx.root, made.body.checkout);
        fs.writeFileSync(path.join(checkoutDir, "untracked.txt"), "work\n");
        calls.length = 0;
        const rel = await release(svc, "sb-bound", made.body.workspaceRef);
        assert.equal(rel.body.preserved, true, "the untracked file is seen in the held folder");
        assert.equal(rel.body.preservation.dirty, true);
        const inspection = calls.filter((args) => args.some((a) => a.startsWith("--git-dir=")));
        assert.ok(inspection.length > 0, "the release inspected the checkout");
        for (const args of inspection) {
            assert.deepEqual(args.slice(0, 2), ["-C", `/proc/${process.pid}/fd/${args[1].split("/").pop()}`], args.join(" "));
            assert.ok(args.includes("--work-tree=."), args.join(" "));
            assert.ok(!args.some((a) => a.includes(checkoutDir)), `git never gets the checkout's path: ${args.join(" ")}`);
        }
    });

    it("describe, retain again, attach and resolve answer only for the folder the record made, in its generation", { skip: linux }, async () => {
        const fx = await fixture();
        const svc = await startOn(fx);
        cleanups.push(svc.close);
        const made = await retain(svc, "sb-fence");
        assert.equal(made.status, 200, JSON.stringify(made.body));
        const describe = () => svc.post("/v1/sandboxes/describe", { sandboxId: "sb-fence", owner: OWNER_ANA, workspaceRef: made.body.workspaceRef });
        const attach = () => svc.post("/v1/leases", {
            checkout: made.body.checkout, sessionId: "sess-fence", rootSessionId: "tree-fence", workerNodeId: "worker-1",
            turnIndex: 1, workspaceRef: made.body.workspaceRef, owner: OWNER_ANA, toolsSandboxKind: "shared",
        });
        const resolve = async (ref) => (await svc.post("/v1/refs/resolve", { refs: [ref] })).body;

        assert.equal((await describe()).status, 200);
        const taken = await attach();
        assert.equal(taken.body.ok, true, JSON.stringify(taken.body));
        const live = await resolve(made.body.checkoutRef);
        assert.equal(live.resolved[made.body.checkoutRef]?.relativePath, made.body.checkout);
        assert.equal(live.resolved[made.body.checkoutRef]?.recoveryOnly, undefined);
        const ended = await svc.call("DELETE", "/v1/sandboxes/leases", { checkout: made.body.checkout, sessionId: "sess-fence", workerNodeId: "worker-1", leaseId: taken.body.leaseId });
        assert.equal(ended.body.deleted, true, JSON.stringify(ended.body));

        // The folder at the checkout path is swapped for a copy: same name, same content, another folder.
        const checkoutDir = path.join(fx.root, made.body.checkout);
        const moved = path.join(fx.root, "sandboxes", "sb-fence", "moved-away");
        fs.renameSync(checkoutDir, moved);
        fs.cpSync(moved, checkoutDir, { recursive: true });
        const refsBefore = Object.keys(svc.service.state().refs.byId).length;
        for (const [what, answer] of [["describe", await describe()], ["retain again", await retain(svc, "sb-fence")]]) {
            assert.equal(answer.status, 409, `${what}: ${JSON.stringify(answer.body)}`);
            assert.equal(answer.body.error?.code, "WORKSPACE_UNSUPPORTED", what);
            assert.equal(answer.body.checkoutRef, undefined, `${what}: no refs`);
        }
        const refusedAttach = await attach();
        assert.equal(refusedAttach.body.ok, false, JSON.stringify(refusedAttach.body));
        assert.equal(refusedAttach.body.code, "WORKSPACE_UNSUPPORTED");
        assert.deepEqual((await resolve(made.body.checkoutRef)).missing, [made.body.checkoutRef], "a replaced folder does not resolve");
        assert.equal(svc.service.state().leases[made.body.checkout]?.length ?? 0, 0, "no lease is recorded");
        assert.equal(Object.keys(svc.service.state().refs.byId).length, refsBefore, "no ref is minted");

        // Release keeps it, without inspecting it; its refs then resolve for recovery only.
        const rel = await release(svc, "sb-fence", made.body.workspaceRef);
        assert.equal(rel.body.preserved, true, JSON.stringify(rel.body));
        assert.match(String(rel.body.preservation?.inspectError), /not inspected: the folder at the checkout path is not the one/);
        assert.equal(rel.body.preservation.checkoutIdentity, undefined, "callers do not see the service's bookkeeping");
        assert.deepEqual((await resolve(made.body.checkoutRef)).missing, [made.body.checkoutRef], "a preserved record's refs are bookkeeping and do not resolve");
        const listed = await svc.post("/v1/sandboxes/preserved", { owner: OWNER_ANA });
        assert.equal(listed.body.preserved.find((entry) => entry.sandboxId === "sb-fence")?.checkoutIdentity, undefined);

        // Discard deletes only the folder the record made; an operator puts it back first.
        const refusedDiscard = await discard(svc, "sb-fence");
        assert.equal(refusedDiscard.status, 409, JSON.stringify(refusedDiscard.body));
        assert.match(String(refusedDiscard.body.error?.message), /operator must recover it/);
        assert.equal(fs.existsSync(path.join(checkoutDir, ".git")), true, "the copy is not deleted");
        fs.rmSync(checkoutDir, { recursive: true });
        fs.renameSync(moved, checkoutDir);
        const discarded = await discard(svc, "sb-fence");
        assert.equal(discarded.status, 200, JSON.stringify(discarded.body));
        assert.equal(fs.existsSync(checkoutDir), false);
        assert.deepEqual((await resolve(made.body.checkoutRef)).missing, [made.body.checkoutRef], "an ended generation resolves to nothing");
    });

    it("resolves a sandbox checkout ref only in its record's current generation", { skip: linux }, async () => {
        const fx = await fixture();
        const stateFile = path.join(fx.root, "..", `state-${path.basename(fx.root)}.json`);
        cleanups.push(() => fs.rmSync(stateFile, { force: true }));
        const first = await startOn(fx, { stateFile });
        const made = await retain(first, "sb-gen");
        assert.equal(made.status, 200, JSON.stringify(made.body));
        await first.close();
        // A ref of the same path and owner, left from another generation.
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        saved.refs.byId["chk-other-generation"] = { ...saved.refs.byId[made.body.checkoutRef], ref: "chk-other-generation", generation: "gen-ended" };
        fs.writeFileSync(stateFile, JSON.stringify(saved));
        const svc = await startOn(fx, { stateFile });
        cleanups.push(svc.close);
        const answer = (await svc.post("/v1/refs/resolve", { refs: [made.body.checkoutRef, "chk-other-generation"] })).body;
        assert.equal(answer.resolved[made.body.checkoutRef]?.generation, made.body.generation);
        assert.deepEqual(answer.missing, ["chk-other-generation"]);
    });

    it("removes a checkout only with custody of the folder it checked, and finishes a removal that stopped part way", { skip: linux }, async () => {
        const fx = await fixture();
        const svc = await startOn(fx);
        cleanups.push(svc.close);
        const holder = path.join(fx.root, "sandboxes");

        // Another folder takes the checkout's name just before the removal: it is put back, untouched.
        const swapped = await retain(svc, "sb-swap");
        const swapDir = path.join(fx.root, swapped.body.checkout);
        const realAway = path.join(holder, "sb-swap", "real-away");
        const renameSync = fs.renameSync;
        let swappedOnce = false;
        fs.renameSync = (from, to, ...rest) => {
            if (!swappedOnce && typeof to === "string" && /\.ps-removing-/.test(to)) {
                swappedOnce = true;
                renameSync(swapDir, realAway);
                fs.mkdirSync(swapDir);
                fs.writeFileSync(path.join(swapDir, "other.txt"), "keep\n");
            }
            return renameSync(from, to, ...rest);
        };
        let refused;
        try {
            refused = await release(svc, "sb-swap", swapped.body.workspaceRef);
        } finally {
            fs.renameSync = renameSync;
        }
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.match(String(refused.body.error?.message), /nothing was deleted/);
        assert.equal(fs.readFileSync(path.join(swapDir, "other.txt"), "utf8"), "keep\n", "the other folder is put back, untouched");
        assert.equal(fs.existsSync(path.join(realAway, ".git")), true, "the checked folder is untouched too");
        assert.equal(svc.service.state().sandboxes["sb-swap"]?.status, "retained", "the record is kept");

        // A removal that stops part way is recorded, and the next release finishes it.
        const partly = await retain(svc, "sb-partial");
        const partlyDir = path.join(fx.root, partly.body.checkout);
        const rmdir = fs.promises.rmdir;
        let failed = false;
        fs.promises.rmdir = async (p, ...rest) => {
            if (!failed && typeof p === "string" && p.endsWith("/objects")) {
                failed = true;
                throw Object.assign(new Error("I/O error"), { code: "EIO" });
            }
            return rmdir(p, ...rest);
        };
        let stopped;
        try {
            stopped = await release(svc, "sb-partial", partly.body.workspaceRef);
        } finally {
            fs.promises.rmdir = rmdir;
        }
        assert.notEqual(stopped.status, 200, JSON.stringify(stopped.body));
        const record = svc.service.state().sandboxes["sb-partial"];
        assert.match(String(record?.removal?.destination), /^\.ps-removing-[0-9a-f]{16}$/, "the record names the removal in progress");
        assert.equal(record.removal.phase, "moved");
        assert.equal(record.removal.source, "app");
        assert.equal(fs.existsSync(partlyDir), false, "the checkout's name is already gone");
        const finished = await release(svc, "sb-partial", partly.body.workspaceRef);
        assert.equal(finished.status, 200, JSON.stringify(finished.body));
        assert.equal(finished.body.released, true);
        assert.equal(finished.body.preserved, false);
        assert.equal(fs.existsSync(path.join(holder, "sb-partial")), false, "the removal is finished");
        assert.equal(svc.service.state().sandboxes["sb-partial"], undefined);
    });

    // A service with a state file: restart(edit) stops it, lets edit() change the saved state and the
    // folders as a crash would leave them, and starts it again.
    async function withState(fx) {
        const stateFile = path.join(fx.root, "..", `state-${path.basename(fx.root)}.json`);
        cleanups.push(() => fs.rmSync(stateFile, { force: true }));
        let svc = await startOn(fx, { stateFile });
        cleanups.push(() => svc.close());
        return {
            get svc() { return svc; },
            async restart(edit) {
                await svc.close();
                const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
                edit(saved);
                fs.writeFileSync(stateFile, JSON.stringify(saved));
                svc = await startOn(fx, { stateFile });
                return svc;
            },
        };
    }

    it("a removal that stops part way is proven after a restart, then finished, undone, or kept for an operator", { skip: linux }, async () => {
        const fx = await fixture();
        const run = await withState(fx);
        const made = {};
        for (const id of ["sb-after-move", "sb-placeholder", "sb-lost"]) {
            made[id] = (await retain(run.svc, id)).body;
            assert.ok(made[id].checkoutRef, JSON.stringify(made[id]));
        }
        const parent = (id) => path.join(fx.root, "sandboxes", id);
        const away = fs.mkdtempSync(path.join(os.tmpdir(), "ps-c8-away-"));
        cleanups.push(() => fs.rmSync(away, { recursive: true, force: true }));
        const intent = (saved, id, destination) => {
            const record = saved.sandboxes[id];
            record.removal = { source: "app", destination, ...record.checkoutIdentity, phase: "intent" };
        };
        const svc = await run.restart((saved) => {
            // The crash came right after the rename: the checkout is at its private name.
            fs.renameSync(path.join(parent("sb-after-move"), "app"), path.join(parent("sb-after-move"), ".ps-removing-00000000000000a1"));
            intent(saved, "sb-after-move", ".ps-removing-00000000000000a1");
            // The crash came after the empty placeholder was made, before the rename.
            fs.mkdirSync(path.join(parent("sb-placeholder"), ".ps-removing-00000000000000b2"));
            intent(saved, "sb-placeholder", ".ps-removing-00000000000000b2");
            // Neither name holds the checkout any more.
            fs.renameSync(path.join(parent("sb-lost"), "app"), path.join(away, "app"));
            intent(saved, "sb-lost", ".ps-removing-00000000000000c3");
        });

        // While a removal is pending, nothing is handed out.
        const moved = made["sb-after-move"];
        assert.deepEqual((await svc.post("/v1/refs/resolve", { refs: [moved.checkoutRef] })).body.missing, [moved.checkoutRef], "a checkout being removed does not resolve");
        const described = await svc.post("/v1/sandboxes/describe", { sandboxId: "sb-after-move", owner: OWNER_ANA, workspaceRef: moved.workspaceRef });
        assert.equal(described.status, 409, JSON.stringify(described.body));
        assert.match(String(described.body.error?.message), /change to this checkout is pending/);

        // Moved before the crash: the removal finishes and the sandbox closes.
        const finished = await release(svc, "sb-after-move", moved.workspaceRef);
        assert.equal(finished.status, 200, JSON.stringify(finished.body));
        assert.equal(finished.body.released, true);
        assert.equal(finished.body.preserved, false);
        assert.equal(fs.existsSync(parent("sb-after-move")), false);

        // Only the placeholder was made: it goes, and the release decides again (here unsaved work is kept).
        fs.writeFileSync(path.join(parent("sb-placeholder"), "app", "unsaved.txt"), "work\n");
        const undone = await release(svc, "sb-placeholder", made["sb-placeholder"].workspaceRef);
        assert.equal(undone.status, 200, JSON.stringify(undone.body));
        assert.equal(undone.body.preserved, true, "inspected again and kept");
        assert.equal(undone.body.preservation.dirty, true);
        assert.deepEqual(fs.readdirSync(parent("sb-placeholder")), ["app"], "the placeholder is gone");

        // Custody cannot be proven: the release keeps the record and its refs, and closes and revokes nothing.
        const lost = made["sb-lost"];
        const kept = await release(svc, "sb-lost", lost.workspaceRef);
        assert.equal(kept.status, 200, JSON.stringify(kept.body));
        assert.equal(kept.body.preserved, true);
        assert.match(String(kept.body.preservation?.inspectError), /cannot prove where its folder is/);
        assert.ok(svc.service.state().refs.byId[lost.checkoutRef], "its refs are not revoked");
        assert.equal(svc.service.state().closedSandboxes["sb-lost"], undefined, "it is not closed");
        const refused = await discard(svc, "sb-lost");
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.match(String(refused.body.error?.message), /operator must recover it/);
        assert.ok(svc.service.state().preservedSandboxes["sb-lost"]?.removal, "the pending removal stays recorded");
        assert.equal(fs.existsSync(path.join(away, "app", ".git")), true, "the moved checkout is untouched");
    });

    it("a move into place that stops part way is adopted when it is proven, and kept for an operator when not", { skip: linux }, async () => {
        const fx = await fixture();
        const run = await withState(fx);
        const installed = (await retain(run.svc, "sb-installed")).body;
        const unproven = (await retain(run.svc, "sb-unproven")).body;
        const svc = await run.restart((saved) => {
            for (const id of ["sb-installed", "sb-unproven"]) {
                // As if the crash came right after the move, before the record said so.
                const record = saved.sandboxes[id];
                record.status = "preparing";
                record.staging = { name: ".ps-staging-00000000000000d4", ...record.checkoutIdentity, phase: "installing" };
                delete record.checkoutIdentity;
            }
            // The second one's checkout is then replaced by a copy: a folder the record never made.
            const dir = path.join(fx.root, unproven.checkout);
            fs.renameSync(dir, `${dir}-orig`);
            fs.cpSync(`${dir}-orig`, dir, { recursive: true });
        });

        const adopted = await retain(svc, "sb-installed");
        assert.equal(adopted.status, 200, JSON.stringify(adopted.body));
        assert.equal(adopted.body.workspaceRef, installed.workspaceRef);
        const record = svc.service.state().sandboxes["sb-installed"];
        assert.equal(record.status, "retained");
        assert.equal(record.staging, undefined);
        assert.ok(record.checkoutIdentity, "the moved checkout is adopted");

        const refused = await retain(svc, "sb-unproven");
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.match(String(refused.body.error?.message), /cannot prove where its folder is/);
        assert.equal(svc.service.state().sandboxes["sb-unproven"]?.status, "preparing", "the reservation is kept");
        assert.equal(fs.existsSync(path.join(fx.root, unproven.checkout, ".git")), true, "the copy is untouched");
        assert.equal(fs.existsSync(path.join(fx.root, `${unproven.checkout}-orig`, ".git")), true, "and so is the original");
    });

    it("a record with no recorded folder identity owns no folder: nothing is handed out or deleted, and release keeps it", { skip: linux }, async () => {
        const fx = await fixture();
        const run = await withState(fx);
        const src = (await retain(run.svc, "sb-legacy-src")).body;
        const checkoutDir = path.join(fx.root, "sandboxes", "sb-legacy", "app");
        const svc = await run.restart((saved) => {
            // A record from an older service, whose folder is another physical checkout.
            fs.mkdirSync(path.dirname(checkoutDir));
            fs.chmodSync(path.dirname(checkoutDir), 0o755);
            fs.cpSync(path.join(fx.root, src.checkout), checkoutDir, { recursive: true });
            saved.sandboxes["sb-legacy"] = {
                sandboxId: "sb-legacy", owner: { provider: OWNER_ANA.provider, subject: OWNER_ANA.subject }, repo: "app",
                checkout: "sandboxes/sb-legacy/app", workspaceRef: "wsref-legacy", generation: "gen-legacy", workingRelativePath: "",
                folderSpecs: null, status: "retained", createdAt: Date.now(), updatedAt: Date.now(), sourceRef: "src-legacy", checkoutRef: "chk-legacy",
            };
            const meta = { ...saved.refs.byId[src.checkoutRef], relativePath: "sandboxes/sb-legacy/app", generation: "gen-legacy", checkoutRef: "chk-legacy" };
            saved.refs.byId["src-legacy"] = { ...meta, ref: "src-legacy" };
            saved.refs.byId["chk-legacy"] = { ...meta, ref: "chk-legacy" };
        });

        const described = await svc.post("/v1/sandboxes/describe", { sandboxId: "sb-legacy", owner: OWNER_ANA, workspaceRef: "wsref-legacy" });
        assert.equal(described.status, 409, JSON.stringify(described.body));
        assert.match(String(described.body.error?.message), /names no folder identity/);
        const attached = await svc.post("/v1/leases", {
            checkout: "sandboxes/sb-legacy/app", sessionId: "s-legacy", rootSessionId: "t-legacy", workerNodeId: "w-1",
            turnIndex: 1, workspaceRef: "wsref-legacy", owner: OWNER_ANA, toolsSandboxKind: "shared",
        });
        assert.equal(attached.body.ok, false, JSON.stringify(attached.body));
        assert.deepEqual((await svc.post("/v1/refs/resolve", { refs: ["chk-legacy"] })).body.missing, ["chk-legacy"]);
        const rel = await release(svc, "sb-legacy", "wsref-legacy");
        assert.equal(rel.status, 200, JSON.stringify(rel.body));
        assert.equal(rel.body.preserved, true);
        assert.match(String(rel.body.preservation?.inspectError), /not inspected: this record names no folder identity/);
        assert.equal(rel.body.preservation.head, undefined, "not inspected");
        const refused = await discard(svc, "sb-legacy");
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.match(String(refused.body.error?.message), /names no folder identity.*operator must recover it/);
        assert.equal(fs.existsSync(path.join(checkoutDir, ".git")), true, "the folder is untouched");
    });

    it("touches a checkout only while the sandbox's folder is the service's own and no one else can write in it", { skip: linux }, async () => {
        const fx = await fixture();
        const svc = await startOn(fx);
        cleanups.push(svc.close);
        const made = (await retain(svc, "sb-perm")).body;
        const parentDir = path.join(fx.root, "sandboxes", "sb-perm");
        assert.equal(fs.statSync(parentDir).mode & 0o777, 0o755, "the service makes it 0755");
        fs.chmodSync(parentDir, 0o775);
        const described = await svc.post("/v1/sandboxes/describe", { sandboxId: "sb-perm", owner: OWNER_ANA, workspaceRef: made.workspaceRef });
        assert.equal(described.status, 409, JSON.stringify(described.body));
        assert.match(String(described.body.error?.message), /others can write in it/);
        assert.deepEqual((await svc.post("/v1/refs/resolve", { refs: [made.checkoutRef] })).body.missing, [made.checkoutRef]);
        const rel = await release(svc, "sb-perm", made.workspaceRef);
        assert.equal(rel.body.preserved, true, JSON.stringify(rel.body));
        assert.match(String(rel.body.preservation?.inspectError), /not inspected: .*others can write in it/);
        assert.deepEqual((await svc.post("/v1/refs/resolve", { refs: [made.checkoutRef] })).body.missing, [made.checkoutRef], "preserved refs do not resolve");
        const refused = await discard(svc, "sb-perm");
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        fs.chmodSync(parentDir, 0o755);
        const done = await discard(svc, "sb-perm");
        assert.equal(done.status, 200, JSON.stringify(done.body));
        assert.equal(fs.existsSync(parentDir), false);
    });

    it("hands out nothing while a release works on the checkout, and gives a named clone a deadline", { skip: linux }, async () => {
        const fx = await fixture();
        let inspecting = null;
        const timeouts = [];
        const svc = await startOn(fx, {
            namedCloneTimeoutMs: 4321,
            runGit: async (args, opts = {}) => {
                if (args[0] === "-C" && ["clone", "remote", "config"].includes(args[2])) timeouts.push(opts.timeoutMs);
                if (inspecting && args.some((a) => a.startsWith("--git-dir="))) {
                    const hold = inspecting;
                    inspecting = null;
                    await hold;
                }
                return git(args, { cwd: opts.cwd, env: opts.env });
            },
        });
        cleanups.push(svc.close);
        const made = (await retain(svc, "sb-busy")).body;
        assert.ok(timeouts.length > 0 && timeouts.every((t) => t === 4321), `named clone and setup get the deadline: ${timeouts}`);
        assert.deepEqual((await svc.post("/v1/refs/resolve", { refs: [made.checkoutRef] })).body.missing, [], "it resolves before the release");
        let go;
        inspecting = new Promise((resolve) => { go = resolve; });
        const released = release(svc, "sb-busy", made.workspaceRef);
        await until(() => inspecting === null, "the release's inspection");
        const during = await svc.post("/v1/refs/resolve", { refs: [made.checkoutRef] });
        go();
        assert.deepEqual(during.body.missing, [made.checkoutRef], "a checkout being released does not resolve");
        assert.equal((await released).body.released, true);
    });

    it("keeps a checkout whose own ignore rules hide untracked files, and deletes one only on a positive proof", { skip: linux }, async () => {
        const fx = await fixture();
        const svc = await startOn(fx);
        cleanups.push(svc.close);

        // An untracked .gitignore that hides itself and another untracked file: status shows nothing.
        const hidden = (await retain(svc, "sb-hidden")).body;
        const dir = path.join(fx.root, hidden.checkout);
        fs.mkdirSync(path.join(dir, "notes"));
        fs.writeFileSync(path.join(dir, "notes", ".gitignore"), "*\n");
        fs.writeFileSync(path.join(dir, "notes", "draft.txt"), "unsaved\n");
        assert.equal(await git(["status", "--porcelain", "--untracked-files=all"], { cwd: dir }), "", "status shows nothing");
        const kept = await release(svc, "sb-hidden", hidden.workspaceRef);
        assert.equal(kept.status, 200, JSON.stringify(kept.body));
        assert.equal(kept.body.preserved, true, "the hidden work is kept");
        assert.equal(kept.body.published, false);
        assert.match(String(kept.body.preservation?.inspectError), /untracked files beyond the service's transient patterns: "notes\/"/);
        assert.equal(fs.readFileSync(path.join(dir, "notes", "draft.txt"), "utf8"), "unsaved\n");

        // A file that only the service's own transient patterns cover does not keep it.
        const exempt = (await retain(svc, "sb-exempt")).body;
        fs.writeFileSync(path.join(fx.root, exempt.checkout, `.nfs${"0".repeat(24)}`), "x");
        const gone = await release(svc, "sb-exempt", exempt.workspaceRef);
        assert.equal(gone.status, 200, JSON.stringify(gone.body));
        assert.equal(gone.body.published, true);
        assert.equal(gone.body.preserved, false);
        assert.equal(fs.existsSync(path.join(fx.root, exempt.checkout)), false);
    });

    it("keeps a checkout whose only untracked file has a name made of whitespace and a tracked rule hides", { skip: linux }, async () => {
        const fx = await fixture();
        // Published: a .gitignore that ignores a file named by one space.
        await fx.pushUpstream({ branch: "main", files: { ".gitignore": "\\ \n" }, message: "ignore a file named by one space" });
        await fx.fetchMirror();
        // The service's own runner: Git runs in the held folder through its descriptor.
        const svc = await startOn(fx);
        cleanups.push(svc.close);
        const made = (await retain(svc, "sb-space")).body;
        assert.ok(made.checkoutRef, JSON.stringify(made));
        const dir = path.join(fx.root, made.checkout);
        assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "\\ \n");
        fs.writeFileSync(path.join(dir, " "), "the only copy\n");
        assert.equal(await git(["status", "--porcelain", "--untracked-files=all"], { cwd: dir }), "", "ordinary status shows nothing");
        const rel = await release(svc, "sb-space", made.workspaceRef);
        assert.equal(rel.status, 200, JSON.stringify(rel.body));
        assert.equal(rel.body.preserved, true, "the file named by whitespace is kept");
        assert.match(String(rel.body.preservation?.inspectError), /transient patterns: " "/);
        assert.equal(fs.readFileSync(path.join(dir, " "), "utf8"), "the only copy\n");
    });
});
