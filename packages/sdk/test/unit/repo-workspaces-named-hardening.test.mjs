/**
 * Named sandbox checkout hardening in the reference repo service
 * (examples/repo-workspaces/repo-service.mjs and provider.mjs):
 *   W-F3  a release deletes a checkout only when nothing in it is unpublished: a detached
 *         HEAD, a tag, a stash entry, a moved remote-tracking ref, a local exclude, an
 *         assume-unchanged entry, a half-done am or a linked worktree keeps it.
 *   W-F4  named routes need the service credential and are off without one; a configured
 *         writer lease check answers exactly for release and discard; the pod entry point
 *         reads its credentials from files or env.
 *   W-F5  a named lease needs the service credential, is held for the worker the credential
 *         proves, and is one instance (leaseId) that only DELETE /v1/sandboxes/leases ends;
 *         a late release of an older turn leaves the newer attachment alone, and only the
 *         host ends an ended session's lease without its leaseId.
 *   W-F5-R the provider releases only the lease its own attaches hold, and the service refuses
 *         an attach older than the session's newest.
 *   W-F2-R a named folder is attached only by its real path: a link on the path is refused,
 *         and a checkout that changes while its lease is taken is refused and its lease ends.
 *   W-F5-R2 the service orders a session's attaches: a same-turn attach replaces a live lease
 *         only by naming its leaseId, never by a Worker's clock; a replayed attach makes no new
 *         lease, also after a restart; a late release of one of two same-turn attaches ends nothing.
 *   W-F2-R2 a named checkout is attached only at its root, at the consuming boundary too.
 *   W-F5-R3 the service accepts a session's attach only above the highest epoch it accepted, for
 *         the life of the sandbox record, so no attach is accepted twice; a provider release ends
 *         a lease only when it names exactly one attach here, so a repeated release ends nothing.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";
import * as repoService from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider, createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { combineWorkspaceProviders } from "../../dist/index.js";

const { MARKER_FILE, createRepoService } = repoService;

const linuxOnly = process.platform !== "linux" && "named sandbox checkouts need Linux";
const OWNER = { provider: "idp", subject: "user-ana", email: "ana@example.invalid" };
const HOST_TOKEN = "named-hardening-host-token";
const cleanups = [];

after(async () => {
    for (const fn of cleanups.reverse()) await fn();
});

async function start(extra = {}, { token = HOST_TOKEN } = {}) {
    const fx = await createGitFixture();
    cleanups.push(() => fx.cleanup());
    const service = createRepoService({
        root: fx.root, rootName: "fx", repos: { app: { remote: fx.remote } }, idleCloneMs: 0, log: () => {},
        ...(token ? { hostToken: token } : {}), ...extra,
    });
    const url = await service.listen();
    cleanups.push(() => service.close());
    const call = async (method, pathname, body, headers = {}) => {
        const res = await fetch(new URL(pathname, url), {
            method,
            headers: { "content-type": "application/json", ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
    };
    const authed = (method, pathname, body, headers = {}) => call(method, pathname, body, { authorization: `Bearer ${HOST_TOKEN}`, ...headers });
    const retain = async (sandboxId) => {
        const made = await authed("POST", "/v1/sandboxes/retain", { sandboxId, owner: OWNER, repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        return { ...made.body, dir: path.join(fx.root, made.body.checkout) };
    };
    const release = (sandbox) => authed("POST", "/v1/sandboxes/release", { sandboxId: sandbox.sandboxId, owner: OWNER, workspaceRef: sandbox.workspaceRef });
    return { fx, service, url, call, authed, retain, release };
}

describe("W-F3: a named release deletes only a checkout whose work is all published", { skip: linuxOnly }, () => {
    it("deletes an untouched checkout and keeps one whose only new commit is on a detached HEAD", async () => {
        const svc = await start();
        const clean = await svc.retain("sb-clean");
        const cleanRelease = await svc.release(clean);
        assert.equal(cleanRelease.status, 200, JSON.stringify(cleanRelease.body));
        assert.equal(cleanRelease.body.preserved, false, JSON.stringify(cleanRelease.body));
        assert.equal(fs.existsSync(clean.dir), false, "an untouched checkout is deleted");

        const detached = await svc.retain("sb-detached");
        await git(["-C", detached.dir, "switch", "-q", "--detach"]);
        await git(["-C", detached.dir, "commit", "-q", "--allow-empty", "-m", "only on a detached HEAD"]);
        assert.equal(await git(["-C", detached.dir, "status", "--porcelain"]), "", "precondition: the tree is clean");
        const kept = await svc.release(detached);
        assert.equal(kept.status, 200, JSON.stringify(kept.body));
        assert.equal(kept.body.preserved, true, JSON.stringify(kept.body));
        assert.equal(kept.body.published, false);
        assert.match(kept.body.inspectError, /not in the mirror: .*HEAD/);
        assert.ok(fs.existsSync(path.join(detached.dir, ".git")), "the detached commit's checkout is kept");
    });

    it("keeps a commit that only a tag, a stash entry or a moved remote-tracking ref holds", async () => {
        const svc = await start();
        const tagged = await svc.retain("sb-tag");
        await git(["-C", tagged.dir, "commit", "-q", "--allow-empty", "-m", "tagged then dropped"]);
        await git(["-C", tagged.dir, "tag", "local-only"]);
        await git(["-C", tagged.dir, "reset", "-q", "--hard", "HEAD~1"]);

        const stashed = await svc.retain("sb-stash");
        const tracked = (await git(["-C", stashed.dir, "ls-files"])).split("\n").filter(Boolean)[0];
        fs.appendFileSync(path.join(stashed.dir, tracked), "\nstashed change\n");
        await git(["-C", stashed.dir, "stash", "push", "-q"]);

        const moved = await svc.retain("sb-moved");
        await git(["-C", moved.dir, "switch", "-q", "-c", "feature"]);
        await git(["-C", moved.dir, "commit", "-q", "--allow-empty", "-m", "never pushed"]);
        await git(["-C", moved.dir, "update-ref", "refs/remotes/origin/feature", "HEAD"]);

        for (const [sandbox, ref] of [[tagged, "refs/tags/local-only"], [stashed, "refs/stash"], [moved, "refs/heads/feature"]]) {
            assert.equal(await git(["-C", sandbox.dir, "status", "--porcelain"]), "", `precondition: ${sandbox.sandboxId} is clean`);
            const kept = await svc.release(sandbox);
            assert.equal(kept.status, 200, JSON.stringify(kept.body));
            assert.equal(kept.body.preserved, true, `${sandbox.sandboxId}: ${JSON.stringify(kept.body)}`);
            assert.ok(kept.body.unpublishedRefs.includes(ref), `${sandbox.sandboxId} names ${ref}: ${JSON.stringify(kept.body)}`);
            assert.ok(fs.existsSync(path.join(sandbox.dir, ".git")), `${sandbox.sandboxId} is kept`);
        }
    });

    it("keeps files hidden by the checkout's own exclude or index flags, a half-done am and a linked worktree", async () => {
        const svc = await start();
        const excluded = await svc.retain("sb-exclude");
        fs.appendFileSync(path.join(excluded.dir, ".git", "info", "exclude"), "notes.txt\n");
        fs.writeFileSync(path.join(excluded.dir, "notes.txt"), "local notes\n");

        const assumed = await svc.retain("sb-assume");
        const tracked = (await git(["-C", assumed.dir, "ls-files"])).split("\n").filter(Boolean)[0];
        await git(["-C", assumed.dir, "update-index", "--assume-unchanged", tracked]);
        fs.appendFileSync(path.join(assumed.dir, tracked), "\nhidden change\n");

        const amending = await svc.retain("sb-am");
        fs.mkdirSync(path.join(amending.dir, ".git", "rebase-apply"));
        fs.writeFileSync(path.join(amending.dir, ".git", "rebase-apply", "0001"), "From: someone\n\na patch not yet applied\n");

        const linked = await svc.retain("sb-worktree");
        await git(["-C", linked.dir, "worktree", "add", "-q", "--detach", path.join(svc.fx.root, "wt-outside")]);

        for (const sandbox of [excluded, assumed, amending, linked]) {
            assert.equal(await git(["-C", sandbox.dir, "status", "--porcelain"]), "", `precondition: ${sandbox.sandboxId} looks clean`);
            const kept = await svc.release(sandbox);
            assert.equal(kept.status, 200, JSON.stringify(kept.body));
            assert.equal(kept.body.preserved, true, `${sandbox.sandboxId}: ${JSON.stringify(kept.body)}`);
            assert.ok(fs.existsSync(path.join(sandbox.dir, ".git")), `${sandbox.sandboxId} is kept`);
        }
    });
});

describe("W-F4: named routes need the service credential; the writer lease check answers exactly", () => {
    it("a service with no credential, as the direct entry point starts, has its named routes off", async () => {
        const svc = await start({}, { token: null });
        for (const [pathname, body] of [
            ["/v1/sandboxes/retain", { sandboxId: "sb-off", owner: OWNER, repo: "app" }],
            ["/v1/sandboxes/describe", { sandboxId: "sb-off", owner: OWNER, workspaceRef: "wsref-x" }],
            ["/v1/sandboxes/release", { sandboxId: "sb-off", owner: OWNER, workspaceRef: "wsref-x" }],
        ]) {
            const answer = await svc.call("POST", pathname, body);
            assert.equal(answer.status, 403, `${pathname}: ${JSON.stringify(answer.body)}`);
            assert.equal(answer.body.error.code, "HOST_AUTH_DISABLED");
        }
        assert.deepEqual(svc.service.state().sandboxes, {}, "nothing was retained");
        assert.deepEqual(svc.service.state().closedSandboxes, {}, "nothing was closed");
    });

    it("describe needs the credential", { skip: linuxOnly }, async () => {
        const svc = await start();
        const sandbox = await svc.retain("sb-describe");
        const body = { sandboxId: sandbox.sandboxId, owner: OWNER, workspaceRef: sandbox.workspaceRef };
        const bare = await svc.call("POST", "/v1/sandboxes/describe", body);
        assert.equal(bare.status, 403, JSON.stringify(bare.body));
        assert.equal(bare.body.error.code, "HOST_AUTH_REQUIRED");
        const described = await svc.authed("POST", "/v1/sandboxes/describe", body);
        assert.equal(described.status, 200, JSON.stringify(described.body));
    });

    it("a configured writer lease check that errs or gives no answer refuses release, and discard asks it too", { skip: linuxOnly }, async () => {
        let answer = () => undefined;
        const svc = await start({ hasActiveWriterLease: async () => answer() });
        const silent = await svc.retain("sb-silent");
        const noAnswer = await svc.release(silent);
        assert.equal(noAnswer.status, 503, JSON.stringify(noAnswer.body));
        assert.equal(noAnswer.body.error.code, "WORKSPACE_UNAVAILABLE");
        answer = () => { throw new Error("lease store unreachable"); };
        const failed = await svc.release(silent);
        assert.equal(failed.status, 503, JSON.stringify(failed.body));
        assert.ok(fs.existsSync(path.join(silent.dir, ".git")), "nothing was removed");

        answer = () => false;
        const dirty = await svc.retain("sb-dirty");
        fs.writeFileSync(path.join(dirty.dir, "work.txt"), "unpublished\n");
        const preserved = await svc.release(dirty);
        assert.equal(preserved.body.preserved, true, JSON.stringify(preserved.body));
        answer = () => true;
        const discard = { sandboxId: dirty.sandboxId, owner: OWNER, confirmDiscard: true };
        const busy = await svc.authed("POST", "/v1/sandboxes/preserved/discard", discard);
        assert.equal(busy.status, 409, JSON.stringify(busy.body));
        assert.equal(busy.body.error.code, "WORKSPACE_BUSY");
        assert.ok(fs.existsSync(path.join(dirty.dir, "work.txt")), "a writer's checkout is not discarded");
        answer = () => false;
        const discarded = await svc.authed("POST", "/v1/sandboxes/preserved/discard", discard);
        assert.equal(discarded.status, 200, JSON.stringify(discarded.body));
        assert.equal(fs.existsSync(dirty.dir), false);
    });

    it("the pod entry point reads a credential from its file first and scrubs the inline value", () => {
        const { secretFromEnv } = repoService;
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-secret-env-"));
        cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        const file = path.join(dir, "token");
        fs.writeFileSync(file, "  from-file\n");
        const env = { REPO_SERVICE_HOST_TOKEN: "inline", REPO_SERVICE_HOST_TOKEN_FILE: file, REPO_SERVICE_REF_MINT_TOKEN: " mint " };
        assert.equal(secretFromEnv(env, "REPO_SERVICE_HOST_TOKEN"), "from-file");
        assert.equal(secretFromEnv(env, "REPO_SERVICE_REF_MINT_TOKEN"), "mint");
        assert.equal(secretFromEnv(env, "REPO_SERVICE_UNSET_TOKEN"), undefined);
        assert.equal("REPO_SERVICE_HOST_TOKEN" in env || "REPO_SERVICE_REF_MINT_TOKEN" in env, false, "inline values are scrubbed");
        fs.writeFileSync(file, "\n");
        assert.throws(() => secretFromEnv({ REPO_SERVICE_HOST_TOKEN_FILE: file }, "REPO_SERVICE_HOST_TOKEN"), /empty file/);
    });
});

describe("W-F5: named leases are credentialed, per worker and per lease instance", { skip: linuxOnly }, () => {
    const leaseBody = (sandbox, extra = {}) => ({
        checkout: sandbox.checkout, sessionId: "session-1", rootSessionId: "tree-1", workerNodeId: "worker-a", turnIndex: 1,
        workspaceRef: sandbox.workspaceRef, owner: OWNER, ...extra,
    });

    it("a named lease needs the credential, answers a leaseId, and only that instance on that worker ends it", async () => {
        const svc = await start();
        const sandbox = await svc.retain("sb-lease");
        const bare = await svc.call("POST", "/v1/leases", leaseBody(sandbox));
        assert.equal(bare.status, 403, JSON.stringify(bare.body));
        assert.equal(bare.body.error.code, "HOST_AUTH_REQUIRED");
        assert.equal(svc.service.state().leases[sandbox.checkout], undefined, "no lease without the credential");

        const taken = await svc.authed("POST", "/v1/leases", leaseBody(sandbox));
        assert.equal(taken.body.ok, true, JSON.stringify(taken.body));
        assert.match(taken.body.leaseId, /^lease-[0-9a-f]{32}$/);

        const end = { checkout: sandbox.checkout, sessionId: "session-1", workerNodeId: "worker-a", leaseId: taken.body.leaseId };
        const openDelete = await svc.call("DELETE", "/v1/leases", { checkout: sandbox.checkout, sessionId: "session-1" });
        assert.equal(openDelete.body.deleted, false, JSON.stringify(openDelete.body));
        assert.equal((await svc.call("DELETE", "/v1/sandboxes/leases", end)).status, 403, "ending it needs the credential too");
        assert.equal((await svc.release(sandbox)).status, 409, "the live lease still holds the checkout");

        assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", { ...end, leaseId: "lease-0" })).body.deleted, false);
        assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", { ...end, workerNodeId: "worker-b" })).body.deleted, false);
        const ended = await svc.authed("DELETE", "/v1/sandboxes/leases", end);
        assert.equal(ended.body.deleted, true, JSON.stringify(ended.body));
        assert.equal((await svc.release(sandbox)).status, 200);
    });

    it("with authenticateWorker a lease is taken and ended only by the worker the credential proves", async () => {
        const svc = await start({ authenticateWorker: (req) => req.headers["x-worker"] ?? null });
        const sandbox = await svc.retain("sb-worker");
        const wrong = await svc.authed("POST", "/v1/leases", leaseBody(sandbox), { "x-worker": "worker-b" });
        assert.equal(wrong.status, 403, JSON.stringify(wrong.body));
        assert.equal(svc.service.state().leases[sandbox.checkout], undefined);
        const taken = await svc.authed("POST", "/v1/leases", leaseBody(sandbox), { "x-worker": "worker-a" });
        assert.equal(taken.body.ok, true, JSON.stringify(taken.body));
        const end = { checkout: sandbox.checkout, sessionId: "session-1", workerNodeId: "worker-a", leaseId: taken.body.leaseId };
        assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", end, { "x-worker": "worker-b" })).status, 403);
        assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", end, { "x-worker": "worker-a" })).body.deleted, true);
    });

    it("the provider takes a named lease with the credential and ends that exact instance", async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-named-provider-")));
        cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
        fs.writeFileSync(path.join(root, MARKER_FILE), "ok\n");
        fs.mkdirSync(path.join(root, "sandboxes", "sb-p", "app"), { recursive: true });
        const calls = [];
        const fetchImpl = async (url, init) => {
            calls.push({ method: init.method, path: new URL(url).pathname, auth: init.headers.authorization, body: JSON.parse(init.body) });
            const body = init.method === "POST" ? { ok: true, leaseId: "lease-provider-1" } : { deleted: true };
            return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        };
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "a", path: root }], serviceUrls: { a: "http://repo-service.invalid" }, mintToken: "mint-token", fetchImpl });
        const req = {
            sessionId: "session-p", rootSessionId: "tree-p", workerNodeId: "worker-p", turnIndex: 3,
            workspace: { root: "a", folder: "sandboxes/sb-p/app" }, workspaceRef: "wsref-p", owner: OWNER,
        };
        const attached = await provider.ensureAttached(req);
        assert.equal(attached.ok, true, JSON.stringify(attached));
        await provider.release(req);
        assert.deepEqual(calls.map((c) => `${c.method} ${c.path} ${c.auth}`), [
            "POST /v1/leases Bearer mint-token",
            "DELETE /v1/sandboxes/leases Bearer mint-token",
        ]);
        assert.equal(calls[0].body.workspaceRef, "wsref-p");
        assert.deepEqual(calls[1].body, { checkout: "sandboxes/sb-p/app", sessionId: "session-p", workerNodeId: "worker-p", leaseId: "lease-provider-1" });
    });

    it("a release goes only to the service that keeps the folders; a Worker without it refuses, and may be asked again", async () => {
        const asked = [];
        const fetchImpl = async (url) => { asked.push(new URL(url).host); return Response.json({ ok: true, workspaceRef: "wsref-p" }); };
        const provider = (serviceUrls) => createRepoWorkspaceProvider({ roots: [{ name: "a", path: "/a" }, { name: "b", path: "/b" }], serviceUrls, fetchImpl });
        const [onlyA, both, none] = [provider({ a: "http://a.invalid" }), provider({ a: "http://a.invalid", b: "http://b.invalid" }), provider({})];
        const release = async (from, root, lifetime) => { const { ok, code, retryable } = await from.releaseSandbox({ sandboxId: "sb-p", owner: OWNER, workspaceRef: "wsref-p", lifetime, ...(root ? { root } : {}) }); return [ok, code, retryable, asked.splice(0).join()]; };
        const kept = await onlyA.retainForSandbox({ sandboxId: "sb-p", owner: OWNER, workspace: null });
        assert.deepEqual([kept.root, asked.splice(0)], ["a", ["a.invalid"]]);
        for (const lifetime of ["shared", "dedicated"]) {
            // A root without a service is no reason to keep the folders of another one.
            assert.deepEqual(await release(onlyA, "a", lifetime), [true, undefined, undefined, "a.invalid"]);
            assert.deepEqual(await release(onlyA, "b", lifetime), [false, "WORKSPACE_UNAVAILABLE", true, ""]);
            assert.deepEqual(await release(both, "b", lifetime), [true, undefined, undefined, "b.invalid"]);
            assert.deepEqual(await release(both, undefined, lifetime), [true, undefined, undefined, "a.invalid,b.invalid"]);
            assert.deepEqual(await release(none, undefined, lifetime), [false, "WORKSPACE_UNAVAILABLE", true, ""]);
        }
        const combined = combineWorkspaceProviders([createPlainRootProvider({ roots: [{ name: "home", path: "/home" }] }), onlyA]);
        assert.deepEqual([(await combined.retainForSandbox({ sandboxId: "sb-p", owner: OWNER, workspace: null, defaults: null })).root, asked.splice(0)], ["a", ["a.invalid"]]);
        assert.deepEqual([await release(combined, "a"), await release(combined, "c")], [[true, undefined, undefined, "a.invalid"], [false, "WORKSPACE_UNAVAILABLE", true, ""]]);
    });

    it("a delayed release of turn 1 after the attach of turn 2 ends nothing; turn 2 ends its own lease once", async () => {
        // The provider regression from the TLA+ check (artifact c8-late-release.tgz, repro.mjs).
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "named-turn-check-")));
        cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
        const folder = "sandboxes/sb-p/app";
        fs.writeFileSync(path.join(root, MARKER_FILE), "ok\n");
        fs.mkdirSync(path.join(root, folder), { recursive: true });
        const calls = [];
        const fetchImpl = async (_url, init) => {
            const { turnIndex, leaseId } = JSON.parse(init.body);
            calls.push([init.method, turnIndex ?? leaseId]);
            return Response.json(init.method === "POST" ? { ok: true, leaseId: `instance-${turnIndex}` } : { deleted: true });
        };
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "a", path: root }], serviceUrls: { a: "http://repo.invalid" }, fetchImpl });
        const first = {
            sessionId: "session-p", rootSessionId: "tree-p", workerNodeId: "worker-p", turnIndex: 1,
            workspace: { schema: 1, root: "a", folder }, workspaceRef: "wsref-p", owner: { provider: "test", subject: "p" },
        };
        const second = { ...first, turnIndex: 2 };
        for (const req of [first, second]) assert.equal((await provider.ensureAttached(req)).ok, true);
        await provider.release({ ...first, reason: "moved" });
        assert.equal(calls.some(([method, id]) => method === "DELETE" && id === "instance-2"), false, "release(1) selected the lease for turn 2");
        await provider.release({ ...first, workerNodeId: "worker-q", turnIndex: 3, reason: "moved" });
        assert.equal(calls.filter(([method]) => method === "DELETE").length, 0, "another worker's release ends nothing here");
        await provider.release({ ...second, reason: "ended" });
        assert.deepEqual(calls, [["POST", 1], ["POST", 2], ["DELETE", "instance-2"]]);
    });

    it("an attach that arrives after a newer attach of the same session is refused, and the newer lease stays", async () => {
        const svc = await start();
        const sandbox = await svc.retain("sb-order");
        const newer = await svc.authed("POST", "/v1/leases", leaseBody(sandbox, { turnIndex: 2, epoch: 1 }));
        assert.equal(newer.body.ok, true, JSON.stringify(newer.body));
        for (const older of [
            { turnIndex: 1, epoch: 2 }, { turnIndex: 2, epoch: 2 }, { turnIndex: 2, epoch: 2, replaces: "lease-0" },
            { turnIndex: 1, epoch: 2, replaces: newer.body.leaseId }, { turnIndex: 2, epoch: 1, replaces: newer.body.leaseId },
        ]) {
            const late = await svc.authed("POST", "/v1/leases", leaseBody(sandbox, older));
            assert.equal(late.body.ok, false, `${JSON.stringify(older)}: ${JSON.stringify(late.body)}`);
        }
        assert.deepEqual(svc.service.state().leases[sandbox.checkout].map((entry) => entry.leaseId), [newer.body.leaseId], "the newer lease is untouched");
        assert.equal((await svc.release(sandbox)).status, 409, "and still protects the checkout");
        const later = await svc.authed("POST", "/v1/leases", leaseBody(sandbox, { turnIndex: 2, epoch: 2, replaces: newer.body.leaseId }));
        assert.equal(later.body.ok, true, "an attach of the same turn that names the live lease replaces it");
        const end = { checkout: sandbox.checkout, sessionId: "session-1", workerNodeId: "worker-a", leaseId: later.body.leaseId };
        assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", end)).body.deleted, true);
    });

    it("an old worker's attach that completes after the newer turn's cannot replace its lease", async () => {
        const svc = await start({ refMintToken: "mint-token" });
        const sandbox = await svc.retain("sb-delay");
        const roots = [{ name: "fx", path: svc.fx.root }];
        let letOldPostGo;
        const oldPostHeld = new Promise((resolve) => { letOldPostGo = resolve; });
        const delayedFetch = async (url, init) => {
            if (init.method === "POST") await oldPostHeld;
            return fetch(url, init);
        };
        const oldWorker = createRepoWorkspaceProvider({ roots, serviceUrls: { fx: svc.url }, mintToken: "mint-token", fetchImpl: delayedFetch });
        const newWorker = createRepoWorkspaceProvider({ roots, serviceUrls: { fx: svc.url }, mintToken: "mint-token" });
        const turn = (turnIndex, workerNodeId) => ({
            sessionId: "session-1", rootSessionId: "tree-1", workerNodeId, turnIndex,
            workspace: { schema: 1, root: "fx", folder: sandbox.checkout }, workspaceRef: sandbox.workspaceRef, owner: OWNER,
        });
        const oldAttach = oldWorker.ensureAttached(turn(1, "worker-old"));
        const current = await newWorker.ensureAttached(turn(2, "worker-new"));
        assert.equal(current.ok, true, JSON.stringify(current));
        letOldPostGo();
        const late = await oldAttach;
        assert.equal(late.ok, false, JSON.stringify(late));
        await oldWorker.release(turn(1, "worker-old"));
        assert.deepEqual(svc.service.state().leases[sandbox.checkout].map((entry) => entry.workerNodeId), ["worker-new"]);
        assert.equal((await svc.release(sandbox)).status, 409, "the newer turn's lease still protects the checkout");
        await newWorker.release(turn(2, "worker-new"));
        assert.equal(svc.service.state().leases[sandbox.checkout], undefined);
        assert.equal((await svc.release(sandbox)).status, 200);
    });

    it("only the host ends an ended session's named lease without its leaseId", async () => {
        const svc = await start({ refMintToken: "mint-token" });
        const sandbox = await svc.retain("sb-ended");
        const worker = { authorization: "Bearer mint-token" };
        const taken = await svc.call("POST", "/v1/leases", leaseBody(sandbox), worker);
        assert.equal(taken.body.ok, true, JSON.stringify(taken.body));
        const byWorker = await svc.call("DELETE", "/v1/sandboxes/leases", { checkout: sandbox.checkout, sessionId: "session-1", terminal: true }, worker);
        assert.equal(byWorker.status, 403, JSON.stringify(byWorker.body));

        // As releaseDetachedMemberSandboxWorkspaceLeases calls it on the host: no cached lease, turnIndex -1.
        const ending = {
            sessionId: "session-1", rootSessionId: "session-1", workerNodeId: "", turnIndex: -1, reason: "ended",
            workspace: { schema: 1, root: "fx", folder: sandbox.checkout }, workspaceRef: sandbox.workspaceRef, owner: OWNER,
        };
        const roots = [{ name: "fx", path: svc.fx.root }];
        await createRepoWorkspaceProvider({ roots, serviceUrls: { fx: svc.url }, mintToken: "mint-token" }).release(ending);
        assert.equal(svc.service.state().leases[sandbox.checkout]?.length, 1, "a worker without the leaseId ends nothing");
        await createRepoWorkspaceProvider({ roots, serviceUrls: { fx: svc.url }, hostToken: HOST_TOKEN }).release(ending);
        assert.equal(svc.service.state().leases[sandbox.checkout], undefined, "the host ended the lease");
        assert.equal((await svc.release(sandbox)).status, 200);
    });

    it("a named folder reached through a link is refused before any lease; the real path is what attaches", async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-named-alias-")));
        cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
        fs.writeFileSync(path.join(root, MARKER_FILE), "ok\n");
        fs.mkdirSync(path.join(root, "sandboxes", "sb-a", "app"), { recursive: true });
        fs.mkdirSync(path.join(root, "sandboxes", "sb-b", "app"), { recursive: true });
        fs.symlinkSync("../../sb-b/app", path.join(root, "sandboxes", "sb-a", "app", "sub"));
        const calls = [];
        const fetchImpl = async (_url, init) => {
            calls.push(init.method);
            return Response.json(init.method === "POST" ? { ok: true, leaseId: "lease-a" } : { deleted: true });
        };
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "a", path: root }], serviceUrls: { a: "http://repo.invalid" }, mintToken: "mint-token", fetchImpl });
        const req = (folder) => ({
            sessionId: "session-a", rootSessionId: "tree-a", workerNodeId: "worker-a", turnIndex: 1,
            workspace: { schema: 1, root: "a", folder }, workspaceRef: "wsref-a", owner: OWNER,
        });
        const viaLink = await provider.ensureAttached(req("sandboxes/sb-a/app/sub"));
        assert.equal(viaLink.ok, false, JSON.stringify(viaLink));
        assert.equal(viaLink.code, "WORKSPACE_PATH_INVALID");
        assert.deepEqual(calls, [], "no lease was asked for");
        const plain = await provider.ensureAttached(req("sandboxes/sb-a/app"));
        assert.equal(plain.ok, true, JSON.stringify(plain));
        assert.equal(plain.path, path.join(root, "sandboxes", "sb-a", "app"));
    });

    it("a checkout root that turns into a link to another checkout while its lease is taken is refused, and the lease ends", async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-named-swap-")));
        cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
        fs.writeFileSync(path.join(root, MARKER_FILE), "ok\n");
        const sub = path.join(root, "sandboxes", "sb-a", "app");
        fs.mkdirSync(sub, { recursive: true });
        fs.mkdirSync(path.join(root, "sandboxes", "sb-b", "app"), { recursive: true });
        fs.writeFileSync(path.join(root, "sandboxes", "sb-b", "app", "secret.txt"), "another owner's work\n");
        const calls = [];
        const fetchImpl = async (_url, init) => {
            const body = JSON.parse(init.body);
            if (init.method === "POST") {
                // The root changes while the service takes the lease.
                fs.renameSync(sub, `${sub}-was`);
                fs.symlinkSync("../sb-b/app", sub);
                calls.push("POST");
                return Response.json({ ok: true, leaseId: "lease-swap" });
            }
            calls.push(`${init.method} ${body.leaseId}`);
            return Response.json({ deleted: true });
        };
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "a", path: root }], serviceUrls: { a: "http://repo.invalid" }, mintToken: "mint-token", fetchImpl });
        const req = {
            sessionId: "session-a", rootSessionId: "tree-a", workerNodeId: "worker-a", turnIndex: 1,
            workspace: { schema: 1, root: "a", folder: "sandboxes/sb-a/app" }, workspaceRef: "wsref-a", owner: OWNER,
        };
        const attached = await provider.ensureAttached(req);
        assert.equal(attached.ok, false, JSON.stringify(attached));
        assert.equal(attached.code, "WORKSPACE_ATTACH_FAILED");
        assert.equal(attached.path, undefined, "no path to the other checkout is handed out");
        assert.deepEqual(calls, ["POST", "DELETE lease-swap"], "the lease taken for it ends");
        await provider.release(req);
        assert.deepEqual(calls, ["POST", "DELETE lease-swap"], "and nothing else is released for it");
    });
});

describe("W-F5-R2: the service orders a session's named attaches; a release presents its own receipt", { skip: linuxOnly }, () => {
    const leaseBody = (sandbox, extra = {}) => ({
        checkout: sandbox.checkout, sessionId: "session-1", rootSessionId: "tree-1", workerNodeId: "worker-a", turnIndex: 1,
        workspaceRef: sandbox.workspaceRef, owner: OWNER, ...extra,
    });
    const leaseIds = (svc, sandbox) => svc.service.state().leases[sandbox.checkout]?.map((entry) => entry.leaseId) ?? [];
    const attachReq = (sandbox, workerNodeId, turnIndex) => ({
        sessionId: "session-1", rootSessionId: "tree-1", workerNodeId, turnIndex,
        workspace: { schema: 1, root: "fx", folder: sandbox.checkout }, workspaceRef: sandbox.workspaceRef, owner: OWNER,
    });

    it("a late release of the first of two same-turn attaches leaves the second's lease; the last release ends it", async () => {
        const svc = await start({ refMintToken: "mint-token" });
        const sandbox = await svc.retain("sb-same-turn");
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "fx", path: svc.fx.root }], serviceUrls: { fx: svc.url }, mintToken: "mint-token" });
        const req = attachReq(sandbox, "worker-a", 6);
        assert.equal((await provider.ensureAttached(req)).ok, true);
        const [firstReceipt] = leaseIds(svc, sandbox);
        const second = await provider.ensureAttached(req);
        assert.equal(second.ok, true, `a second attach of the turn names the first receipt and replaces it: ${JSON.stringify(second)}`);
        const [secondReceipt] = leaseIds(svc, sandbox);
        assert.notEqual(secondReceipt, firstReceipt);
        await provider.release({ ...req, reason: "moved" });
        assert.deepEqual(leaseIds(svc, sandbox), [secondReceipt], "the first attach's release leaves the second attach's lease");
        assert.equal((await svc.release(sandbox)).status, 409, "which still protects the checkout");
        const byOld = await svc.authed("DELETE", "/v1/sandboxes/leases", { checkout: sandbox.checkout, sessionId: "session-1", workerNodeId: "worker-a", leaseId: firstReceipt });
        assert.equal(byOld.body.deleted, false, "the first receipt ends nothing");
        await provider.release({ ...req, reason: "ended" });
        assert.deepEqual(leaseIds(svc, sandbox), [], "the last release ends the lease with the current receipt");
        assert.equal((await svc.release(sandbox)).status, 200);
    });

    it("two Workers' attaches of one turn are ordered by the service, never by their clocks: equal or skewed, the second waits", async () => {
        const serviceClock = Date.now();
        const svc = await start({ refMintToken: "mint-token", now: () => serviceClock });
        const roots = [{ name: "fx", path: svc.fx.root }];
        const realNow = Date.now;
        const attachAt = async (provider, req, clock) => {
            Date.now = () => clock;
            try { return await provider.ensureAttached(req); } finally { Date.now = realNow; }
        };
        for (const [name, skewMs] of [["equal", 0], ["ahead", 5_000], ["behind", -5_000]]) {
            const sandbox = await svc.retain(`sb-clock-${name}`);
            const first = createRepoWorkspaceProvider({ roots, serviceUrls: { fx: svc.url }, mintToken: "mint-token" });
            const second = createRepoWorkspaceProvider({ roots, serviceUrls: { fx: svc.url }, mintToken: "mint-token" });
            assert.equal((await attachAt(first, attachReq(sandbox, "worker-a", 4), serviceClock)).ok, true, name);
            const held = leaseIds(svc, sandbox);
            const late = await attachAt(second, attachReq(sandbox, "worker-b", 4), serviceClock + skewMs);
            assert.equal(late.ok, false, `${name} clock: ${JSON.stringify(late)}`);
            assert.equal(late.code, "WORKSPACE_BUSY", name);
            assert.deepEqual(leaseIds(svc, sandbox), held, `${name} clock: the first Worker's lease stays`);
            await first.release({ ...attachReq(sandbox, "worker-a", 4), reason: "moved" });
            assert.deepEqual(leaseIds(svc, sandbox), [], `${name} clock: its own release ends it`);
            assert.equal((await attachAt(second, attachReq(sandbox, "worker-b", 4), serviceClock + skewMs)).ok, true, `${name} clock: then the other Worker attaches`);
        }
    });

    it("the service's order survives its restart: an older turn or an accepted attach stays refused", async () => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "named-marks-"));
        cleanups.push(() => fs.rmSync(stateDir, { recursive: true, force: true }));
        const stateFile = path.join(stateDir, "state.json");
        const svc = await start({ stateFile });
        const sandbox = await svc.retain("sb-restart");
        const accepted = leaseBody(sandbox, { turnIndex: 5, epoch: 1 });
        const taken = await svc.authed("POST", "/v1/leases", accepted);
        assert.equal(taken.body.ok, true, JSON.stringify(taken.body));
        const end = { checkout: sandbox.checkout, sessionId: "session-1", workerNodeId: "worker-a", leaseId: taken.body.leaseId };
        assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", end)).body.deleted, true);
        const restarted = createRepoService({
            root: svc.fx.root, rootName: "fx", repos: { app: { remote: svc.fx.remote } }, idleCloneMs: 0, log: () => {}, hostToken: HOST_TOKEN, stateFile,
        });
        const url = await restarted.listen();
        cleanups.push(() => restarted.close());
        const post = async (body) => (await fetch(new URL("/v1/leases", url), {
            method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${HOST_TOKEN}` }, body: JSON.stringify(body),
        })).json();
        assert.equal((await post(accepted)).ok, false, "the accepted attach, replayed");
        assert.equal((await post(leaseBody(sandbox, { turnIndex: 4, epoch: 2 }))).ok, false, "an older turn");
        const next = await post(leaseBody(sandbox, { turnIndex: 5, epoch: 2 }));
        assert.equal(next.ok, true, JSON.stringify(next));
        assert.equal(next.epoch, 2);
    });
});

describe("W-F5-R3: an attach is accepted once, and a release ends only the attach it names", { skip: linuxOnly }, () => {
    const leaseBody = (sandbox, extra = {}) => ({
        checkout: sandbox.checkout, sessionId: "session-1", rootSessionId: "tree-1", workerNodeId: "worker-a", turnIndex: 1,
        workspaceRef: sandbox.workspaceRef, owner: OWNER, ...extra,
    });
    const leaseIds = (svc, sandbox) => svc.service.state().leases[sandbox.checkout]?.map((entry) => entry.leaseId) ?? [];

    it("a replayed release of the first of two same-turn attaches ends nothing; the second ends its own lease once", async () => {
        // The provider regression from the TLA+ check (artifact c8-replay-2abef4394.tar, repro.mjs).
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "named-turn-check-")));
        cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
        const folder = "sandboxes/sb-p/app";
        fs.writeFileSync(path.join(root, MARKER_FILE), "ok\n");
        fs.mkdirSync(path.join(root, folder), { recursive: true });
        const calls = [];
        const fetchImpl = async (_url, init) => {
            const { turnIndex, leaseId } = JSON.parse(init.body);
            calls.push([init.method, turnIndex ?? leaseId]);
            return Response.json(init.method === "POST" ? { ok: true, leaseId: `instance-${calls.length}`, epoch: calls.length } : { deleted: true });
        };
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "a", path: root }], serviceUrls: { a: "http://repo.invalid" }, fetchImpl });
        const first = {
            sessionId: "session-p", rootSessionId: "tree-p", workerNodeId: "worker-p", turnIndex: 1,
            workspace: { schema: 1, root: "a", folder }, workspaceRef: "wsref-p", owner: { provider: "test", subject: "p" },
        };
        const second = { ...first };
        for (const req of [first, second]) assert.equal((await provider.ensureAttached(req)).ok, true);
        await provider.release({ ...first, reason: "moved" });
        await provider.release({ ...first, reason: "moved" });
        assert.equal(calls.some(([method, id]) => method === "DELETE" && id === "instance-2"), false, "replay consumed the second same-turn lease");
        await provider.release({ ...second, reason: "ended" });
        assert.equal(calls.filter(([method, id]) => method === "DELETE" && id === "instance-2").length, 1);
        await provider.release({ ...second, reason: "ended" });
        assert.equal(calls.filter(([method]) => method === "DELETE").length, 1, "a repeated release after the end sends nothing");
    });

    it("a release repeated after the same turn attaches again here leaves the new lease", async () => {
        const svc = await start({ refMintToken: "mint-token" });
        const sandbox = await svc.retain("sb-repeat");
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "fx", path: svc.fx.root }], serviceUrls: { fx: svc.url }, mintToken: "mint-token" });
        const req = {
            sessionId: "session-1", rootSessionId: "tree-1", workerNodeId: "worker-a", turnIndex: 7,
            workspace: { schema: 1, root: "fx", folder: sandbox.checkout }, workspaceRef: sandbox.workspaceRef, owner: OWNER,
        };
        assert.equal((await provider.ensureAttached(req)).ok, true);
        await provider.release({ ...req, reason: "moved" });
        assert.deepEqual(leaseIds(svc, sandbox), [], "the release of the one attach of turn 7 ends its lease");
        assert.equal((await provider.ensureAttached(req)).ok, true, "turn 7 attaches again here");
        const [again] = leaseIds(svc, sandbox);
        assert.ok(again);
        await provider.release({ ...req, reason: "moved" });
        await provider.release({ ...req, reason: "moved" });
        assert.deepEqual(leaseIds(svc, sandbox), [again], "a repeated release of turn 7 ends nothing");
        assert.equal((await svc.release(sandbox)).status, 409, "the new lease still protects the checkout");
        await provider.release({ ...req, reason: "ended" });
        assert.deepEqual(leaseIds(svc, sandbox), [], "the session's end ends it");
        assert.equal((await svc.release(sandbox)).status, 200);
    });

    it("an accepted attach is never accepted again: not after its release, 40 more grants or a day", async () => {
        let clock = Date.now();
        const svc = await start({ now: () => clock });
        const sandbox = await svc.retain("sb-once");
        const first = leaseBody(sandbox, { turnIndex: 3, epoch: 1 });
        const made = await svc.authed("POST", "/v1/leases", first);
        assert.equal(made.body.ok, true, JSON.stringify(made.body));
        const replay = await svc.authed("POST", "/v1/leases", first);
        assert.equal(replay.body.ok, false, JSON.stringify(replay.body));
        assert.equal(replay.body.epoch, 1, "a refusal names the highest accepted epoch");
        assert.deepEqual(leaseIds(svc, sandbox), [made.body.leaseId], "a replay makes no lease");
        const second = leaseBody(sandbox, { turnIndex: 3, epoch: 2, replaces: made.body.leaseId });
        const replaced = await svc.authed("POST", "/v1/leases", second);
        assert.equal(replaced.body.ok, true, JSON.stringify(replaced.body));
        const end = (leaseId) => ({ checkout: sandbox.checkout, sessionId: "session-1", workerNodeId: "worker-a", leaseId });
        for (const unknown of [made.body.leaseId, "lease-unknown"]) {
            assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", end(unknown))).body.deleted, false, "an unknown receipt deletes nothing");
        }
        assert.deepEqual(leaseIds(svc, sandbox), [replaced.body.leaseId]);
        assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", end(replaced.body.leaseId))).body.deleted, true);
        let last = null;
        for (let epoch = 3; epoch <= 42; epoch++) {
            last = await svc.authed("POST", "/v1/leases", leaseBody(sandbox, { turnIndex: epoch, epoch }));
            assert.equal(last.body.ok, true, JSON.stringify(last.body));
        }
        assert.equal((await svc.authed("DELETE", "/v1/sandboxes/leases", end(last.body.leaseId))).body.deleted, true);
        clock += 25 * 60 * 60 * 1000;
        for (const old of [first, second]) {
            const late = await svc.authed("POST", "/v1/leases", old);
            assert.equal(late.body.ok, false, `40 grants and a day later: ${JSON.stringify(late.body)}`);
        }
        assert.deepEqual(leaseIds(svc, sandbox), [], "no replay took a lease");
        assert.equal((await svc.release(sandbox)).status, 200);
    });
});

describe("W-F2-R2: a named checkout is attached only at its root", { skip: linuxOnly }, () => {
    it("prepareWorkspace refuses a folder inside a named checkout before any lease, and hands out only the verified root", async () => {
        const { prepareWorkspace, prepareWorkspaceExtras } = await import("../../dist/workspace.js");
        const svc = await start({ refMintToken: "mint-token" });
        const sandbox = await svc.retain("sb-root-only");
        fs.mkdirSync(path.join(sandbox.dir, "src"), { recursive: true });
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "fx", path: svc.fx.root }], serviceUrls: { fx: svc.url }, mintToken: "mint-token" });
        const req = (folder, extra) => ({
            sessionId: "session-1", rootSessionId: "tree-1", workerNodeId: "worker-a", turnIndex: 1, revision: 1, toolsSandboxKind: "shared",
            workspace: { schema: 1, root: "fx", folder, ...(extra ? { extra } : {}) }, workspaceRef: sandbox.workspaceRef, owner: OWNER,
        });
        const sub = await prepareWorkspace(provider, req(`${sandbox.checkout}/src`));
        assert.equal(sub.ok, false, JSON.stringify(sub));
        assert.equal(sub.code, "WORKSPACE_PATH_INVALID");
        assert.match(String(sub.message), /only at its root/);
        const extras = await prepareWorkspaceExtras(provider, req(sandbox.checkout, { side: { root: "fx", folder: `${sandbox.checkout}/src`, required: true } }));
        assert.equal(extras.length, 1, JSON.stringify(extras));
        assert.equal(extras[0].ok, false, `an extra directory inside the checkout is refused too: ${JSON.stringify(extras)}`);
        assert.equal(svc.service.state().leases[sandbox.checkout], undefined, "no lease is taken for a folder inside the checkout");
        const rooted = await prepareWorkspace(provider, req(sandbox.checkout));
        assert.equal(rooted.ok, true, JSON.stringify(rooted));
        assert.equal(rooted.path, path.join(svc.fx.root, sandbox.checkout), "the root's verified path is what the turn uses");
        assert.equal(svc.service.state().leases[sandbox.checkout]?.length, 1);
    });
});

describe("W-F2-R3: a request in the named namespace is classified by the path it names", { skip: linuxOnly }, () => {
    it("a named folder that resolves to this tree's session clone is refused: no session clone lease or path, and its release ends nothing", async () => {
        const { prepareWorkspace } = await import("../../dist/index.js");
        const svc = await start({ refMintToken: "mint-token" });
        const clone = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-1", repo: "app" });
        assert.equal(clone.status, 200, JSON.stringify(clone.body));
        const sandbox = await svc.retain("sb-alias");
        fs.symlinkSync(path.join("..", "..", "..", "sessions", "tree-1", "app"), path.join(sandbox.dir, "alias"));
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "fx", path: svc.fx.root }], serviceUrls: { fx: svc.url }, mintToken: "mint-token" });
        const req = (folder) => ({
            sessionId: "session-1", rootSessionId: "tree-1", workerNodeId: "worker-a", turnIndex: 1, revision: 1,
            workspace: { schema: 1, root: "fx", folder },
        });
        const own = await prepareWorkspace(provider, req("sessions/tree-1/app"));
        assert.equal(own.ok, true, JSON.stringify(own));
        const ownLease = () => (svc.service.state().leases["sessions/tree-1/app"] ?? []).filter((entry) => entry.sessionId === "session-1");
        assert.equal(ownLease().length, 1);
        const leasesBefore = JSON.stringify(svc.service.state().leases);

        const viaAlias = await prepareWorkspace(provider, req(`${sandbox.checkout}/alias`));
        assert.equal(viaAlias.ok, false, JSON.stringify(viaAlias));
        assert.equal(viaAlias.code, "WORKSPACE_PATH_INVALID");
        assert.equal(viaAlias.path, undefined, "no path is handed out");
        const notARoot = await provider.ensureAttached(req("sandboxes/sb-alias"));
        assert.equal(notARoot.ok, false, JSON.stringify(notARoot));
        assert.equal(notARoot.code, "WORKSPACE_PATH_INVALID");
        assert.equal(JSON.stringify(svc.service.state().leases), leasesBefore, "no lease was taken or changed");

        await provider.release({ ...req(`${sandbox.checkout}/alias`), reason: "moved" });
        assert.equal(ownLease().length, 1, "releasing the refused folder leaves the session clone's lease");
    });
});
