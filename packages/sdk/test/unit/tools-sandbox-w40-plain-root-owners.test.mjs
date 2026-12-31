/**
 * Unit tests for W40/W41 & Opus review Q01–Q10 owner-bound plain roots:
 *  - Q01: `.pilotswarm-owner-bound` root marker fail-closed in both directions (marker without map,
 *    map without marker, symlinked marker) across provider attach, describe/portal projection, and repo-service mint/resolve;
 *    refuses only the affected root while keeping unbound roots (`shared`) alive.
 *  - Q02: `extraRootsFromEnv(env)` shared by `repo-service.mjs` `main()` and lab wrapper; tested via spawned `main()`.
 *  - Q04 (a)–(h): real `register()` -> `createWorkspaceProvider()` -> `prepareWorkspace()`, portal `getSessionWorkspace`
 *    pre-turn-1 projection, launcher startup, case/Unicode NFD/trailing-dot, parent & leaf symlinks in attach/describe/mint,
 *    exact byte-for-byte parity of unbound `shared`, malformed/missing env via `register()`, and req.owner vs catalog mismatch.
 *  - Q05: rejects `anonymous`, overlapping/nested/shared folders, and duplicate JSON keys.
 *  - Q06: cross-checks `req.owner` against catalog row whenever `getCatalog` exists.
 *  - Q07: checks owner & exact folder BEFORE `walkPathNoSymlinks` (missing path returns 403, not 404).
 *  - Q08: `/v1/refs/resolve` re-checks owner-bound refs against live marker and current map.
 *  - Q09: lexical aliases normalizing to owner's own folder (`carol/trial1/`, `carol/./trial1`, `alice/../carol/trial1`)
 *    accepted end-to-end through `prepareWorkspace`; aliases resolving elsewhere refused.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
    PilotSwarmManagementClient,
} from "../../dist/index.js";
import { prepareWorkspace } from "../../dist/workspace.js";
import { validateWorkspaceText } from "../../dist/workspace-check.js";
import {
    MARKER_FILE,
    OWNER_BOUND_MARKER_FILE,
    createRepoService,
    extraRootsFromEnv,
    normalizePlainRootOwnerFolders,
    parsePlainRootOwners,
} from "../../examples/repo-workspaces/repo-service.mjs";
import { createPlainRootProvider } from "../../examples/repo-workspaces/provider.mjs";
import {
    createWorkspaceProvider,
    parsePlainRootOwners as parseFromIndex,
    register,
} from "../../examples/repo-workspaces/index.mjs";

const linuxOnlyPosixRoots = process.platform !== "linux"
    && "extraRootsFromEnv and owner-bound plain-root checks require a Linux Worker host with POSIX absolute paths";
const linuxOnlyMarkerUid = process.platform !== "linux"
    && "POSIX uid-0 / mode-bit .pilotswarm-owner-bound marker checks and extraRootsFromEnv require a Linux Worker host";
const linuxOnlyNfcNfd = process.platform !== "linux"
    && "POSIX byte-exact NFC/NFD directory distinction and uid-0 marker checks require a Linux Worker host";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_SERVICE_PATH = path.resolve(HERE, "../../examples/repo-workspaces/repo-service.mjs");
// Q19: Inject the test runner's uid when verifying real temp markers so the suite
// passes identically under non-root CI (e.g. uid 1000) and root. Production defaults to uid 0.
const TEST_MARKER_UID = typeof process.getuid === "function" ? process.getuid() : 0;

const CAROL = { provider: "dev", subject: "carol", displayName: "Carol" };
const ALICE = { provider: "dev", subject: "alice", displayName: "Alice" };
const BOB = { provider: "dev", subject: "bob", displayName: "Bob" };
const SYSTEM = { provider: "system", subject: "sys" };

const WINTRIAL_MAP = {
    "dev:carol": "carol/trial1",
    "dev:alice": "alice/trial1",
};

function setupTrialFixture({ ownerBoundMarker = true } = {}) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-w40-plain-"));
    const gitRoot = path.join(base, "git");
    const sharedRoot = path.join(base, "shared");
    const wintrialRoot = path.join(base, "wintrial");
    const homeRoot = path.join(base, "home");

    for (const dir of [gitRoot, sharedRoot, wintrialRoot, homeRoot]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, MARKER_FILE), "", "utf8");
    }
    if (ownerBoundMarker) {
        fs.writeFileSync(path.join(wintrialRoot, OWNER_BOUND_MARKER_FILE), "", { encoding: "utf8", mode: 0o644 });
        fs.chmodSync(path.join(wintrialRoot, OWNER_BOUND_MARKER_FILE), 0o644);
    }
    fs.mkdirSync(path.join(sharedRoot, "docs"), { recursive: true });
    for (const user of ["carol", "alice"]) {
        fs.mkdirSync(path.join(wintrialRoot, user, "trial1", "sub"), { recursive: true });
        fs.mkdirSync(path.join(wintrialRoot, user, ".sibling"), { recursive: true });
        fs.mkdirSync(path.join(wintrialRoot, user, ".qual"), { recursive: true });
    }
    return { base, gitRoot, sharedRoot, wintrialRoot, homeRoot };
}

describe("Q05 & Q02: parsePlainRootOwners, extraRootsFromEnv, and startup guards", () => {
    it("parses valid maps and rejects anonymous, duplicate JSON keys, nested/shared grants, and malformed values (Q05)", () => {
        assert.equal(parsePlainRootOwners, parseFromIndex);
        assert.deepEqual(parsePlainRootOwners(""), {});
        assert.deepEqual(parsePlainRootOwners(undefined), {});
        assert.deepEqual(parsePlainRootOwners(JSON.stringify({ wintrial: WINTRIAL_MAP })), { wintrial: WINTRIAL_MAP });
        assert.deepEqual(parsePlainRootOwners({ wintrial: {} }), { wintrial: {} });

        const invalidInputs = [
            "{not-json",
            "[]",
            JSON.stringify({ "bad/root": WINTRIAL_MAP }),
            JSON.stringify({ wintrial: [] }),
            JSON.stringify({ wintrial: { carol: "carol/trial1" } }),
            JSON.stringify({ wintrial: { "system:carol": "carol/trial1" } }),
            JSON.stringify({ wintrial: { "anonymous:anonymous": "carol/trial1" } }),
            JSON.stringify({ wintrial: { "dev:carol": "" } }),
            JSON.stringify({ wintrial: { "dev:carol": "/carol/trial1" } }),
            JSON.stringify({ wintrial: { "dev:carol": "carol/trial1/" } }),
            JSON.stringify({ wintrial: { "dev:carol": "carol/../alice/trial1" } }),
            JSON.stringify({ wintrial: { "dev:carol": "carol/./trial1" } }),
            JSON.stringify({ wintrial: { "dev:carol": "carol\\trial1" } }),
            // Q05: shared & nested grants
            JSON.stringify({ wintrial: { "dev:carol": "carol/trial1", "dev:alice": "carol/trial1" } }),
            JSON.stringify({ wintrial: { "dev:carol": "carol", "dev:alice": "carol/trial1" } }),
            JSON.stringify({ wintrial: { "dev:carol": "carol/trial1", "dev:alice": "carol" } }),
            // Q05: duplicate JSON keys (both inner and outer)
            '{"wintrial":{"dev:carol":"carol/trial1","dev:carol":"alice/trial1"}}',
            '{"wintrial":{"dev:carol":"carol/trial1"},"wintrial":{"dev:alice":"alice/trial1"}}',
        ];
        for (const bad of invalidInputs) {
            assert.throws(() => parsePlainRootOwners(bad), /PS_PLAIN_ROOT_OWNERS/, `Expected rejection for ${bad}`);
        }
        assert.throws(() => normalizePlainRootOwnerFolders(null, "wintrial"), /PS_PLAIN_ROOT_OWNERS/);
    });

    it("extraRootsFromEnv parses extra roots + owner map and refuses unknown/home/duplicate roots (Q02)", () => {
        const parsed = extraRootsFromEnv({
            TSBX_REPO_EXTRA_ROOTS: "home=/ws/home,shared=/ws/shared,wintrial=/ws/wintrial",
            PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
        });
        assert.deepEqual(parsed.home, { path: "/ws/home", kind: "home" });
        assert.deepEqual(parsed.shared, { path: "/ws/shared", kind: "shared" });
        assert.deepEqual(parsed.wintrial, { path: "/ws/wintrial", kind: "plain", ownerFolders: WINTRIAL_MAP });

        assert.throws(
            () => extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: "shared=/ws/shared",
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            }),
            /not listed in TSBX_REPO_EXTRA_ROOTS/,
        );
        assert.throws(
            () => extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: "home=/ws/home",
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ home: WINTRIAL_MAP }),
            }),
            /home root "home" cannot also set ownerFolders/,
        );
        assert.throws(
            () => extraRootsFromEnv({ TSBX_REPO_EXTRA_ROOTS: "shared=/ws/shared,shared=/ws/shared2" }),
            /duplicate extra root/,
        );
    });

    it("register() rejects malformed PS_PLAIN_ROOT_OWNERS, unknown roots, and owner-bound roots in PS_DEFAULT_EXTRAS (Q04g)", async () => {
        const fx = setupTrialFixture();
        const makeFakeWorker = () => ({
            catalog: null,
            provider: null,
            setWorkspaceProvider(p) { this.provider = p; },
            registerTools() {},
        });
        try {
            await assert.rejects(
                () => register(makeFakeWorker(), {
                    env: {
                        PS_WORKSPACE_ROOTS: `git=${fx.gitRoot}`,
                        REPO_SERVICE_URL: "http://127.0.0.1:9999",
                        PS_PLAIN_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                        PS_PLAIN_ROOT_OWNERS: "{bad-json",
                    },
                }),
                /PS_PLAIN_ROOT_OWNERS/,
            );
            await assert.rejects(
                () => register(makeFakeWorker(), {
                    env: {
                        PS_WORKSPACE_ROOTS: `git=${fx.gitRoot}`,
                        REPO_SERVICE_URL: "http://127.0.0.1:9999",
                        PS_PLAIN_ROOTS: `shared=${fx.sharedRoot}`,
                        PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
                    },
                }),
                /not a plain root/,
            );
            assert.throws(
                () => createWorkspaceProvider({
                    roots: [{ name: "git", path: fx.gitRoot }],
                    serviceUrls: { git: "http://127.0.0.1:9999" },
                    plainRoots: [
                        { name: "shared", path: fx.sharedRoot },
                        { name: "wintrial", path: fx.wintrialRoot },
                    ],
                    plainRootOwners: { wintrial: WINTRIAL_MAP },
                    home: { name: "home", path: fx.homeRoot },
                    defaultExtras: ["wintrial"],
                    getCatalog: () => null,
                }),
                /owner-bound plain root "wintrial" cannot be a default extra/,
            );
        } finally {
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });
});

describe("Q01, Q04(a,b,d,e,f,g,h), Q06, Q09: Real provider, prepareWorkspace, and portal projection", () => {
    it("Q04a + Q09: register() -> combined provider -> prepareWorkspace accepts carol aliases, refuses cross-owner/case/NFD/trailing-dot, and keeps shared byte-for-byte unchanged (Q04d, Q04f)", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q04a";
        const hostToken = "host-q04a";
        const capturedMintBodies = [];

        const service = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state.json"),
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `home=${fx.homeRoot},shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            }),
        });
        const serviceUrl = await service.listen(0, "127.0.0.1");

        const sessions = new Map([
            ["sess-carol", { owner: CAROL, isSystem: false }],
            ["sess-alice", { owner: ALICE, isSystem: false }],
            ["sess-bob", { owner: BOB, isSystem: false }],
            ["sess-sys", { owner: SYSTEM, isSystem: true }],
        ]);
        const worker = {
            catalog: { getSession: async (id) => sessions.get(id) ?? null },
            provider: null,
            setWorkspaceProvider(p) { this.provider = p; },
            registerTools() {},
        };
        await register(worker, {
            ownerBoundMarkerUid: TEST_MARKER_UID,
            env: {
                PS_WORKSPACE_ROOTS: `git=${fx.gitRoot}`,
                REPO_SERVICE_URL: serviceUrl,
                REPO_SERVICE_MINT_TOKEN: mintToken,
                PS_PLAIN_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
                PS_HOME_ROOT: `home=${fx.homeRoot}`,
                PS_DEFAULT_EXTRAS: "shared",
            },
        });

        try {
            // Q04a + Q09: Lexical aliases normalizing to carol's own folder pass through validateWorkspaceText + prepareWorkspace
            for (const rawFolder of ["carol/trial1", "carol/trial1/", "carol/./trial1", "alice/../carol/trial1"]) {
                const validated = validateWorkspaceText({ root: "wintrial", folder: rawFolder });
                assert.equal(validated.ok, true, `validateWorkspaceText should normalize ${rawFolder}`);
                const prep = await prepareWorkspace(worker.provider, {
                    sessionId: "sess-carol",
                    rootSessionId: "sess-carol",
                    workspace: validated.workspace,
                    revision: 1,
                    workerNodeId: "w1",
                    turnIndex: 0,
                    purpose: "turn",
                });
                assert.equal(prep.ok, true, `prepareWorkspace should allow alias "${rawFolder}" -> carol/trial1`);
                assert.equal(prep.path, path.join(fx.wintrialRoot, "carol/trial1"));
            }

            // Q04d: Case mismatch, Unicode NFD vs NFC, trailing dot, parent, siblings, and cross-owner all refused
            const nfdFolder = "carol/cafe\u0301";
            const nfcFolder = "carol/caf\u00e9";
            fs.mkdirSync(path.join(fx.wintrialRoot, nfdFolder), { recursive: true });
            fs.mkdirSync(path.join(fx.wintrialRoot, nfcFolder), { recursive: true });
            for (const badFolder of [
                "",
                "carol",
                "Carol/trial1",
                "carol/Trial1",
                "carol/trial1.",
                nfdFolder,
                nfcFolder,
                "carol/.sibling",
                "carol/.qual",
                "carol/trial1/sub",
                "alice/trial1",
                "carol/../alice/trial1",
            ]) {
                const validated = validateWorkspaceText({ root: "wintrial", ...(badFolder ? { folder: badFolder } : {}) });
                assert.equal(validated.ok, true);
                const prep = await prepareWorkspace(worker.provider, {
                    sessionId: "sess-carol",
                    rootSessionId: "sess-carol",
                    workspace: validated.workspace,
                    revision: 1,
                    workerNodeId: "w1",
                    turnIndex: 0,
                    purpose: "turn",
                });
                assert.equal(prep.ok, false, `Expected prepareWorkspace refusal for "${badFolder}"`);
                assert.equal(prep.code, "WORKSPACE_FORBIDDEN");
            }

            // Q06 + Q04h: req.owner disagrees with catalog row -> refused!
            const mismatch = await worker.provider.ensureAttached({
                sessionId: "sess-bob",
                owner: CAROL,
                workspace: { root: "wintrial", folder: "carol/trial1" },
            });
            assert.equal(mismatch.ok, false);
            assert.equal(mismatch.code, "WORKSPACE_FORBIDDEN");
            assert.match(mismatch.message, /does not match session catalog owner/i);

            // Q04f: Unbound `shared` root exact parity — capture mint body (no owner field) + attach + describe shape
            const capturingFetch = async (url, init) => {
                if (String(url).endsWith("/v1/refs/mint")) {
                    capturedMintBodies.push(JSON.parse(String(init?.body ?? "{}")));
                }
                return fetch(url, init);
            };
            const plainWithCapture = createPlainRootProvider({
                roots: [
                    { name: "shared", path: fx.sharedRoot },
                    { name: "wintrial", path: fx.wintrialRoot, ownerFolders: WINTRIAL_MAP },
                ],
                getCatalog: () => worker.catalog,
                serviceUrl,
                mintToken,
                ownerBoundMarkerUid: TEST_MARKER_UID,
                fetchImpl: capturingFetch,
            });
            const sharedAttach = await plainWithCapture.ensureAttached({ sessionId: "sess-bob", workspace: { root: "shared", folder: "docs" } });
            assert.deepEqual(sharedAttach, { ok: true, path: path.join(fx.sharedRoot, "docs") });
            const sharedDesc = await plainWithCapture.describeForSandbox({
                owner: BOB,
                profileId: "lin",
                profileRevision: "r1",
                target: { lifetime: "dedicated", sandboxId: "sb-s", sessionId: "sess-bob", rootSessionId: "sess-bob", workspace: { schema: 1, root: "shared", folder: "docs" }, defaults: null },
                signal: new AbortController().signal,
            });
            assert.equal(sharedDesc.ok, true);
            assert.deepEqual(capturedMintBodies[0], { kind: "plain", rootName: "shared", relativePath: "docs" });
            assert.equal(Object.prototype.hasOwnProperty.call(capturedMintBodies[0], "owner"), false);
        } finally {
            await service.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q01 + Q04b + Q04g: .pilotswarm-owner-bound marker fails closed when env is missing (or marker missing/symlink) across provider, portal pre-turn-1 projection, and repo service while shared stays up", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q01";
        const hostToken = "host-q01";
        // Start repo-service WITHOUT PS_PLAIN_ROOT_OWNERS even though wintrial has .pilotswarm-owner-bound!
        const serviceNoMap = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state-nomap.json"),
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            markerCacheTtlMs: 0,
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
            }),
        });
        const serviceUrl = await serviceNoMap.listen(0, "127.0.0.1");

        const sessions = new Map([
            ["sess-carol", { owner: CAROL, isSystem: false }],
            ["sess-bob", { owner: BOB, isSystem: false }],
        ]);
        const catalog = {
            getSession: async (id) => {
                const s = sessions.get(id);
                if (!s) return null;
                return { sessionId: id, rootSessionId: id, owner: s.owner, isSystem: s.isSystem, toolsSandboxKind: "dedicated" };
            },
            getSessionEventsBefore: async () => [],
            getSessionWorkspaceEventsWithSandboxHint: async () => ({
                events: [],
                sandboxHint: { sessionExists: true, kind: "dedicated", sandboxId: "sb-q01", lifetimeId: "life-1", membershipState: "active" },
            }),
            getSessionCreationConfig: async () => ({ workspace: { schema: 1, root: "wintrial", folder: "carol/trial1" }, workspaceDefaults: null }),
            getSessionSandboxBinding: async () => ({ sandboxId: "sb-q01", kind: "dedicated", membershipState: "active" }),
            getToolsSandbox: async () => ({ sandboxId: "sb-q01", lifetime: "dedicated", profileId: "aks-windows", profileRevision: "w1", computeState: "stopped" }),
        };

        try {
            // 1. Provider WITHOUT owner map sees `.pilotswarm-owner-bound` -> refuses ALL attach & describe on wintrial, keeps shared alive
            const providerNoMap = createPlainRootProvider({
                roots: [
                    { name: "shared", path: fx.sharedRoot },
                    { name: "wintrial", path: fx.wintrialRoot },
                ],
                getCatalog: () => catalog,
                serviceUrl,
                mintToken,
                ownerBoundMarkerUid: TEST_MARKER_UID,
            });
            for (const folder of ["", "carol/trial1"]) {
                const att = await providerNoMap.ensureAttached({ sessionId: "sess-carol", workspace: { root: "wintrial", folder } });
                assert.equal(att.ok, false);
                assert.equal(att.code, "WORKSPACE_FORBIDDEN");
                assert.match(att.message, /\.pilotswarm-owner-bound/);

                const desc = await providerNoMap.describeForSandbox({
                    owner: CAROL,
                    profileId: "aks-windows",
                    profileRevision: "w1",
                    target: { lifetime: "dedicated", sandboxId: "sb-q01", sessionId: "sess-carol", rootSessionId: "sess-carol", workspace: { schema: 1, root: "wintrial", folder }, defaults: null },
                    signal: new AbortController().signal,
                });
                assert.equal(desc.ok, false);
                assert.equal(desc.code, "WORKSPACE_FORBIDDEN");
            }
            // Unbound `shared` root still works on the same process (refuse that ROOT only!)
            assert.equal((await providerNoMap.ensureAttached({ sessionId: "sess-bob", workspace: { root: "shared", folder: "docs" } })).ok, true);

            // 2. Portal pre-turn-1 projection (`PilotSwarmManagementClient.getSessionWorkspace`) refuses when marker present & env missing
            const mgmtNoMap = Object.create(PilotSwarmManagementClient.prototype);
            mgmtNoMap._ensureStarted = () => {};
            mgmtNoMap._catalog = catalog;
            mgmtNoMap.config = { workspaceProvider: providerNoMap };
            mgmtNoMap._sandboxDescribeCache = new Map();
            mgmtNoMap._sandboxLastGoodProjection = new Map();
            const projNoMap = await mgmtNoMap.getSessionWorkspace("sess-carol");
            assert.equal(projNoMap.sandboxProjection?.status, "unavailable");
            assert.equal(projNoMap.sandboxProjection?.lastError?.code, "WORKSPACE_FORBIDDEN");

            // 3. Repo-service WITHOUT map sees `.pilotswarm-owner-bound` -> refuses mint on wintrial, keeps shared alive
            const mintWintrial = await fetch(`${serviceUrl}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL }),
            });
            assert.equal(mintWintrial.status, 403);
            assert.equal((await mintWintrial.json()).error?.code, "WORKSPACE_FORBIDDEN");

            const mintShared = await fetch(`${serviceUrl}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
            });
            assert.equal(mintShared.status, 200);

            // 4. Reverse Q01: map configured, marker MISSING or SYMLINKED -> refused on provider & service
            const providerWithMap = createPlainRootProvider({
                roots: [
                    { name: "shared", path: fx.sharedRoot },
                    { name: "wintrial", path: fx.wintrialRoot, ownerFolders: WINTRIAL_MAP },
                ],
                getCatalog: () => catalog,
                serviceUrl,
                mintToken,
                ownerBoundMarkerUid: TEST_MARKER_UID,
            });
            fs.rmSync(path.join(fx.wintrialRoot, OWNER_BOUND_MARKER_FILE));
            const noMarkerAtt = await providerWithMap.ensureAttached({ sessionId: "sess-carol", workspace: { root: "wintrial", folder: "carol/trial1" } });
            assert.equal(noMarkerAtt.ok, false);
            assert.equal(noMarkerAtt.code, "WORKSPACE_FORBIDDEN");

            fs.symlinkSync(path.join(fx.wintrialRoot, MARKER_FILE), path.join(fx.wintrialRoot, OWNER_BOUND_MARKER_FILE));
            const symMarkerAtt = await providerWithMap.ensureAttached({ sessionId: "sess-carol", workspace: { root: "wintrial", folder: "carol/trial1" } });
            assert.equal(symMarkerAtt.ok, false);
            assert.equal(symMarkerAtt.code, "WORKSPACE_FORBIDDEN");
        } finally {
            await serviceNoMap.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q04b, Q04c, Q04e, Q07, Q08, Q15, Q16: stock main() keeps tokens off, lab wrapper starts on REPO_SERVICE_PORT=0, portal projection, parent+leaf symlinks, 403-before-walk, directory marker, post-attach & resolve marker removal, and revoke on /v1/refs/resolve", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q02-main";
        const hostToken = "host-q02-main";

        const waitForListeningUrl = async (proc, getOut, getErr, label) => {
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline) {
                const match = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(getOut());
                if (match) return match[1];
                if (proc.exitCode !== null) assert.fail(`${label} exited ${proc.exitCode}: ${getErr()}`);
                await new Promise((r) => setTimeout(r, 50));
            }
            assert.fail(`${label} did not log listening URL in time: ${getOut()} ${getErr()}`);
        };

        // Q15 + Q16: Spawn stock repo-service.mjs main() on REPO_SERVICE_PORT=0.
        // Stock main() parses extraRootsFromEnv(env) but NEVER wires hostToken/refMintToken.
        const stockChild = spawn(process.execPath, [REPO_SERVICE_PATH], {
            env: {
                PATH: process.env.PATH,
                REPO_SERVICE_ROOT: fx.gitRoot,
                REPO_SERVICE_ROOT_NAME: "git",
                REPO_SERVICE_REPOS: "{}",
                REPO_SERVICE_STATE_FILE: path.join(fx.base, "state-stock.json"),
                REPO_SERVICE_HOST: "127.0.0.1",
                REPO_SERVICE_PORT: "0",
                REPO_SERVICE_REFRESH_S: "0",
                TSBX_REPO_SERVICE_HOST_TOKEN: hostToken,
                REPO_SERVICE_MINT_TOKEN: mintToken,
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stockOut = "", stockErr = "";
        stockChild.stdout.on("data", (d) => { stockOut += String(d); });
        stockChild.stderr.on("data", (d) => { stockErr += String(d); });

        // In-process service with injectable ownerBoundMarkerUid (Q19) and markerCacheTtlMs: 0
        // so marker mutations on disk take effect immediately regardless of runner uid.
        const service = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state-main.json"),
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            markerCacheTtlMs: 0,
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            }),
        });
        await service.prepare();
        const serviceUrl = await service.listen(0, "127.0.0.1");

        try {
            const stockUrl = await waitForListeningUrl(stockChild, () => stockOut, () => stockErr, "stock main()");
            // Q15: Stock main() does NOT open host/mint endpoints even when token env vars are set
            const stockMint = await fetch(`${stockUrl}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
            });
            assert.equal(stockMint.status, 403);
            assert.equal((await stockMint.json()).error?.code, "HOST_AUTH_DISABLED");
            const stockResolve = await fetch(`${stockUrl}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [] }),
            });
            assert.equal(stockResolve.status, 403);
            assert.equal((await stockResolve.json()).error?.code, "HOST_AUTH_DISABLED");

            const directMint = async (payload) => {
                const res = await fetch(`${serviceUrl}/v1/refs/mint`, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                    body: JSON.stringify(payload),
                });
                return { status: res.status, body: await res.json() };
            };

            const provider = createPlainRootProvider({
                roots: [
                    { name: "shared", path: fx.sharedRoot },
                    { name: "wintrial", path: fx.wintrialRoot, ownerFolders: WINTRIAL_MAP },
                ],
                serviceUrl,
                mintToken,
                ownerBoundMarkerUid: TEST_MARKER_UID,
            });

            // Q04b: Portal pre-turn-1 projection via PilotSwarmManagementClient.getSessionWorkspace for carol, alice, bob
            const makeMgmt = (owner, folder) => {
                const m = Object.create(PilotSwarmManagementClient.prototype);
                m._ensureStarted = () => {};
                m.config = { workspaceProvider: provider };
                m._sandboxDescribeCache = new Map();
                m._sandboxLastGoodProjection = new Map();
                m._catalog = {
                    getSession: async (id) => ({ sessionId: id, rootSessionId: id, owner, isSystem: false, toolsSandboxKind: "dedicated" }),
                    getSessionEventsBefore: async () => [],
                    getSessionWorkspaceEventsWithSandboxHint: async () => ({
                        events: [],
                        sandboxHint: { sessionExists: true, kind: "dedicated", sandboxId: "sb-p", lifetimeId: "life-p", membershipState: "active" },
                    }),
                    getSessionCreationConfig: async () => ({ workspace: { schema: 1, root: "wintrial", folder }, workspaceDefaults: null }),
                    getSessionSandboxBinding: async () => ({ sandboxId: "sb-p", kind: "dedicated", membershipState: "active" }),
                    getToolsSandbox: async () => ({ sandboxId: "sb-p", lifetime: "dedicated", profileId: "aks-windows", profileRevision: "w1", computeState: "stopped" }),
                };
                return m;
            };

            const carolProj = await makeMgmt(CAROL, "carol/trial1").getSessionWorkspace("s-c");
            assert.equal(carolProj.sandboxProjection?.status, "ready");
            assert.equal(carolProj.sandboxProjection?.workspace?.root, "wintrial");
            assert.equal(carolProj.sandboxProjection?.workspace?.folder, "carol/trial1");

            const aliceProj = await makeMgmt(ALICE, "alice/trial1").getSessionWorkspace("s-a");
            assert.equal(aliceProj.sandboxProjection?.status, "ready");
            assert.equal(aliceProj.sandboxProjection?.workspace?.folder, "alice/trial1");

            const bobProj = await makeMgmt(BOB, "carol/trial1").getSessionWorkspace("s-b");
            assert.equal(bobProj.sandboxProjection?.status, "unavailable");
            assert.equal(bobProj.sandboxProjection?.lastError?.code, "WORKSPACE_FORBIDDEN");

            // Q07: bob minting alice/missing gets 403 WORKSPACE_FORBIDDEN (NOT 404!)
            const missingProbe = await directMint({ kind: "plain", rootName: "wintrial", relativePath: "alice/missing", owner: BOB });
            assert.equal(missingProbe.status, 403);
            assert.equal(missingProbe.body.error?.code, "WORKSPACE_FORBIDDEN");

            // Q04e: Parent symlink (`carol` -> symlink) AND leaf symlink (`trial1` -> symlink) refused in attach, describe, AND mint!
            const carolDir = path.join(fx.wintrialRoot, "carol");
            const carolReal = path.join(fx.wintrialRoot, "carol-real");
            fs.renameSync(carolDir, carolReal);
            fs.symlinkSync(carolReal, carolDir);
            assert.equal((await provider.ensureAttached({ sessionId: "s-c", owner: CAROL, workspace: { root: "wintrial", folder: "carol/trial1" } })).code, "WORKSPACE_FORBIDDEN");
            assert.equal((await provider.describeForSandbox({
                owner: CAROL, profileId: "aks-windows", profileRevision: "w1",
                target: { lifetime: "dedicated", sandboxId: "sb-p", sessionId: "s-c", rootSessionId: "s-c", workspace: { schema: 1, root: "wintrial", folder: "carol/trial1" }, defaults: null },
                signal: new AbortController().signal,
            })).code, "WORKSPACE_FORBIDDEN");
            assert.equal((await directMint({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL })).status, 403);
            fs.unlinkSync(carolDir);
            fs.renameSync(carolReal, carolDir);

            const leafDir = path.join(carolDir, "trial1");
            fs.rmSync(leafDir, { recursive: true, force: true });
            fs.symlinkSync(path.join(carolDir, ".sibling"), leafDir);
            assert.equal((await provider.ensureAttached({ sessionId: "s-c", owner: CAROL, workspace: { root: "wintrial", folder: "carol/trial1" } })).code, "WORKSPACE_FORBIDDEN");
            assert.equal((await provider.describeForSandbox({
                owner: CAROL, profileId: "aks-windows", profileRevision: "w1",
                target: { lifetime: "dedicated", sandboxId: "sb-p", sessionId: "s-c", rootSessionId: "s-c", workspace: { schema: 1, root: "wintrial", folder: "carol/trial1" }, defaults: null },
                signal: new AbortController().signal,
            })).code, "WORKSPACE_FORBIDDEN");
            assert.equal((await directMint({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL })).status, 403);
            fs.unlinkSync(leafDir);
            fs.mkdirSync(leafDir, { recursive: true });

            // Q08 + Q16: Mint carol ref, verify resolve succeeds, then test marker removed & marker-as-directory on attach/describe/mint/resolve!
            const minted = await directMint({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL });
            assert.equal(minted.status, 200);
            const carolRef = minted.body.sourceRef;

            const r1 = await fetch(`${serviceUrl}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [carolRef] }),
            });
            assert.equal(r1.status, 200);
            assert.equal((await r1.json()).resolved[carolRef]?.relativePath, "carol/trial1");

            // Q16: Marker removed AFTER a successful attach -> next attach AND resolve both fail closed!
            assert.equal((await provider.ensureAttached({ sessionId: "s-c", owner: CAROL, workspace: { root: "wintrial", folder: "carol/trial1" } })).ok, true);
            const markerPath = path.join(fx.wintrialRoot, OWNER_BOUND_MARKER_FILE);
            fs.rmSync(markerPath);
            const afterRemoveAtt = await provider.ensureAttached({ sessionId: "s-c", owner: CAROL, workspace: { root: "wintrial", folder: "carol/trial1" } });
            assert.equal(afterRemoveAtt.ok, false);
            assert.equal(afterRemoveAtt.code, "WORKSPACE_FORBIDDEN");
            const rRemoved = await fetch(`${serviceUrl}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [carolRef] }),
            });
            assert.equal(rRemoved.status, 200);
            const rRemovedJson = await rRemoved.json();
            assert.equal(rRemovedJson.resolved[carolRef], undefined);
            assert.equal(rRemovedJson.missing.includes(carolRef), true);

            // Q16: Marker is a directory -> refused on attach, describe, mint, and resolve!
            fs.mkdirSync(markerPath, { mode: 0o755 });
            assert.equal((await provider.ensureAttached({ sessionId: "s-c", owner: CAROL, workspace: { root: "wintrial", folder: "carol/trial1" } })).code, "WORKSPACE_FORBIDDEN");
            assert.equal((await provider.describeForSandbox({
                owner: CAROL, profileId: "aks-windows", profileRevision: "w1",
                target: { lifetime: "dedicated", sandboxId: "sb-p", sessionId: "s-c", rootSessionId: "s-c", workspace: { schema: 1, root: "wintrial", folder: "carol/trial1" }, defaults: null },
                signal: new AbortController().signal,
            })).code, "WORKSPACE_FORBIDDEN");
            assert.equal((await directMint({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL })).status, 403);
            const rDir = await fetch(`${serviceUrl}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [carolRef] }),
            });
            assert.equal(rDir.status, 200);
            assert.equal((await rDir.json()).missing.includes(carolRef), true);

            // Restore conforming marker before revoke check
            fs.rmSync(markerPath, { recursive: true, force: true });
            fs.writeFileSync(markerPath, "", { encoding: "utf8", mode: 0o644 });
            fs.chmodSync(markerPath, 0o644);

            await service.close();

            const serviceRevoked = createRepoService({
                root: fx.gitRoot,
                rootName: "git",
                repos: {},
                stateFile: path.join(fx.base, "state-main.json"),
                hostToken,
                refMintToken: mintToken,
                ownerBoundMarkerUid: TEST_MARKER_UID,
                markerCacheTtlMs: 0,
                extraRoots: extraRootsFromEnv({
                    TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                    PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: { "dev:alice": "alice/trial1" } }), // carol revoked!
                }),
            });
            const revUrl = await serviceRevoked.listen(0, "127.0.0.1");
            try {
                const r2 = await fetch(`${revUrl}/v1/refs/resolve`, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                    body: JSON.stringify({ refs: [carolRef] }),
                });
                assert.equal(r2.status, 200);
                const r2Json = await r2.json();
                assert.equal(r2Json.resolved[carolRef], undefined);
                assert.equal(r2Json.missing.includes(carolRef), true);
            } finally {
                await serviceRevoked.close();
            }

            // Q11: Ref minted with ownerBound=true is ALSO refused when service restarts WITHOUT any owner map for wintrial
            const serviceNoMapRestart = createRepoService({
                root: fx.gitRoot,
                rootName: "git",
                repos: {},
                stateFile: path.join(fx.base, "state-main.json"),
                hostToken,
                refMintToken: mintToken,
                ownerBoundMarkerUid: TEST_MARKER_UID,
                markerCacheTtlMs: 0,
                extraRoots: extraRootsFromEnv({
                    TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                }),
            });
            const noMapUrl = await serviceNoMapRestart.listen(0, "127.0.0.1");
            try {
                const r3 = await fetch(`${noMapUrl}/v1/refs/resolve`, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                    body: JSON.stringify({ refs: [carolRef] }),
                });
                assert.equal(r3.status, 200);
                const r3Json = await r3.json();
                assert.equal(r3Json.resolved[carolRef], undefined);
                assert.equal(r3Json.missing.includes(carolRef), true);
            } finally {
                await serviceNoMapRestart.close();
            }
        } finally {
            await service.close().catch(() => {});
            if (stockChild.exitCode === null && stockChild.signalCode === null) {
                stockChild.kill("SIGTERM");
                await new Promise((r) => stockChild.once("exit", r));
            }
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });
});

describe("Q11, Q12, Q13, Q16, Q17: Resolve disk isolation, retryable errors, marker uid/mode, NFC/NFD mapped folder, and missing catalog", () => {
    it("Q11: /v1/refs/resolve never touches disk for unbound shared, checks bound roots at most once per request, and returns retryable 503 without blocking event loop on EIO or hang", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q11";
        const hostToken = "host-q11";
        let lstatMode = "real";
        const lstatCalls = [];
        let releaseHang = null;

        const markerLstatImpl = async (p) => {
            lstatCalls.push(p);
            if (lstatMode === "eio") {
                const err = new Error("simulated I/O error");
                err.code = "EIO";
                throw err;
            }
            if (lstatMode === "hang") {
                await new Promise((resolve) => { releaseHang = resolve; });
                return fs.promises.lstat(p);
            }
            return fs.promises.lstat(p);
        };

        const service = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state-q11.json"),
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            markerCacheTtlMs: 0,
            markerLstatImpl,
            markerLstatTimeoutMs: 2_000,
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            }),
        });
        const url = await service.listen(0, "127.0.0.1");

        try {
            // Mint unbound shared ref and two bound wintrial refs (carol + alice)
            const mintShared = await fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
            });
            assert.equal(mintShared.status, 200);
            const sharedRef = (await mintShared.json()).sourceRef;

            const mintCarol = await fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL }),
            });
            assert.equal(mintCarol.status, 200);
            const carolRef = (await mintCarol.json()).sourceRef;

            const mintAlice = await fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "alice/trial1", owner: ALICE }),
            });
            assert.equal(mintAlice.status, 200);
            const aliceRef = (await mintAlice.json()).sourceRef;

            // 1. Unbound `shared` resolution touches ZERO disk (even when lstatImpl would throw EIO!)
            lstatCalls.length = 0;
            lstatMode = "eio";
            const resShared = await fetch(`${url}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [sharedRef] }),
            });
            assert.equal(resShared.status, 200);
            assert.equal((await resShared.json()).resolved[sharedRef]?.relativePath, "docs");
            assert.equal(lstatCalls.length, 0, "unbound shared resolve must never touch disk");

            // 2. Bound root with multiple refs calls lstat AT MOST ONCE per root per request
            lstatCalls.length = 0;
            lstatMode = "real";
            const resBoth = await fetch(`${url}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [carolRef, aliceRef, sharedRef] }),
            });
            assert.equal(resBoth.status, 200);
            const bothJson = await resBoth.json();
            assert.equal(bothJson.resolved[carolRef]?.relativePath, "carol/trial1");
            assert.equal(bothJson.resolved[aliceRef]?.relativePath, "alice/trial1");
            assert.equal(bothJson.resolved[sharedRef]?.relativePath, "docs");
            assert.equal(lstatCalls.length, 1, "bound root marker must be checked at most once per request");

            // 3. Q26: EIO on a bound root returns HTTP 503 WORKSPACE_UNAVAILABLE for the whole
            // resolve batch (even when mixed with `shared`) so AKS consumers treat it as retryable
            // rather than dropping/hard-failing the folder; standalone `shared` never touches disk.
            lstatMode = "eio";
            const resEio = await fetch(`${url}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [sharedRef, carolRef] }),
            });
            assert.equal(resEio.status, 503);
            assert.equal((await resEio.json()).error?.code, "WORKSPACE_UNAVAILABLE");

            // 4. Hanging lstat times out with 503 while concurrent requests (GET /v1/clones & unbound shared resolve) are NOT blocked!
            lstatMode = "hang";
            const hangPromise = fetch(`${url}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [carolRef] }),
            });
            const concurrentStart = Date.now();
            const [clonesRes, concurrentSharedRes] = await Promise.all([
                fetch(`${url}/v1/clones?rootSessionId=s-1`),
                fetch(`${url}/v1/refs/resolve`, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                    body: JSON.stringify({ refs: [sharedRef] }),
                }),
            ]);
            const concurrentElapsedMs = Date.now() - concurrentStart;
            assert.equal(clonesRes.status, 200);
            assert.equal(concurrentSharedRes.status, 200);
            assert.equal((await concurrentSharedRes.json()).resolved[sharedRef]?.relativePath, "docs");
            assert.equal(concurrentElapsedMs < 1_000, true, `concurrent requests must not block on hanging lstat (${concurrentElapsedMs} ms)`);

            const resHang = await hangPromise;
            assert.equal(resHang.status, 503);
            assert.equal((await resHang.json()).error?.code, "WORKSPACE_UNAVAILABLE");
            if (releaseHang) releaseHang();
        } finally {
            await service.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q12: EIO on marker returns retryable errors (WORKSPACE_ATTACH_FAILED / UNAVAILABLE + retryAfterMs / 503) and shared recovers on next call", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q12";
        const hostToken = "host-q12";
        let failEio = true;

        const service = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state-q12.json"),
            hostToken,
            refMintToken: mintToken,
            markerLstatImpl: async (p) => {
                if (failEio) {
                    const err = new Error("transient NFS EIO");
                    err.code = "EIO";
                    throw err;
                }
                return fs.promises.lstat(p);
            },
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            }),
        });
        const url = await service.listen(0, "127.0.0.1");

        let probeEio = true;
        const provider = createPlainRootProvider({
            roots: [
                { name: "shared", path: fx.sharedRoot },
                { name: "wintrial", path: fx.wintrialRoot, ownerFolders: WINTRIAL_MAP },
            ],
            serviceUrl: url,
            mintToken,
            probeOutOfProcess: async (rootPath, folder) => {
                if (probeEio) {
                    return { marker: "ok", ownerBound: { status: "error", code: "EIO", message: "transient EIO" }, rel: folder, hasSymlink: false };
                }
                return { marker: "ok", ownerBound: { status: "absent" }, rel: folder, hasSymlink: false };
            },
        });

        try {
            // Provider ensureAttached returns retryable WORKSPACE_ATTACH_FAILED with retryAfterMs (NOT FORBIDDEN)
            const attEio = await provider.ensureAttached({ sessionId: "s-1", owner: BOB, workspace: { root: "shared", folder: "docs" } });
            assert.equal(attEio.ok, false);
            assert.equal(attEio.code, "WORKSPACE_ATTACH_FAILED");
            assert.equal(typeof attEio.retryAfterMs, "number");

            // Provider describeForSandbox returns retryable WORKSPACE_UNAVAILABLE with retryAfterMs
            const descEio = await provider.describeForSandbox({
                owner: BOB, profileId: "lin", profileRevision: "r1",
                target: { lifetime: "dedicated", sandboxId: "sb-1", sessionId: "s-1", rootSessionId: "s-1", workspace: { schema: 1, root: "shared", folder: "docs" }, defaults: null },
                signal: new AbortController().signal,
            });
            assert.equal(descEio.ok, false);
            assert.equal(descEio.code, "WORKSPACE_UNAVAILABLE");
            assert.equal(descEio.retryable, true);
            assert.equal(typeof descEio.retryAfterMs, "number");

            // Service /v1/refs/mint returns 503 WORKSPACE_UNAVAILABLE on EIO
            const mintEio = await fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
            });
            assert.equal(mintEio.status, 503);
            assert.equal((await mintEio.json()).error?.code, "WORKSPACE_UNAVAILABLE");

            // Once transient EIO clears, shared works cleanly on the very next call!
            probeEio = false;
            failEio = false;
            const attOk = await provider.ensureAttached({ sessionId: "s-1", owner: BOB, workspace: { root: "shared", folder: "docs" } });
            assert.equal(attOk.ok, true);
            const mintOk = await fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
            });
            assert.equal(mintOk.status, 200);
        } finally {
            await service.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q13: marker requires uid 0 and non-group/other-writable mode; unbound shared ignores non-conforming marker with warning, bound wintrial refuses it", { skip: linuxOnlyMarkerUid }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q13";
        const hostToken = "host-q13";
        const makeFakeStat = ({ uid, mode, isFile = true }) => ({ uid, mode, isFile: () => isFile });

        for (const [label, fakeStat] of [
            ["uid 1000 regular file", makeFakeStat({ uid: 1000, mode: 0o100644, isFile: true })],
            ["uid 1000 symlink", makeFakeStat({ uid: 1000, mode: 0o120777, isFile: false })],
            ["uid 0 group-writable 0664", makeFakeStat({ uid: 0, mode: 0o100664, isFile: true })],
            ["uid 0 world-writable 0646", makeFakeStat({ uid: 0, mode: 0o100646, isFile: true })],
        ]) {
            const service = createRepoService({
                root: fx.gitRoot,
                rootName: "git",
                repos: {},
                stateFile: path.join(fx.base, `state-q13-${label.replace(/\W+/g, "_")}.json`),
                hostToken,
                refMintToken: mintToken,
                markerLstatImpl: async () => fakeStat,
                extraRoots: extraRootsFromEnv({
                    TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                    PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
                }),
            });
            const url = await service.listen(0, "127.0.0.1");

            const provider = createPlainRootProvider({
                roots: [
                    { name: "shared", path: fx.sharedRoot },
                    { name: "wintrial", path: fx.wintrialRoot, ownerFolders: WINTRIAL_MAP },
                ],
                serviceUrl: url,
                mintToken,
                probeOutOfProcess: async (_rootPath, folder) => ({
                    marker: "ok",
                    ownerBound: { status: "nonconforming", reason: label, uid: fakeStat.uid, mode: fakeStat.mode },
                    rel: folder,
                    hasSymlink: false,
                }),
            });

            try {
                // Unbound `shared` ignores non-conforming marker and keeps working across attach, describe, and mint
                const sharedAtt = await provider.ensureAttached({ sessionId: "s-1", owner: BOB, workspace: { root: "shared", folder: "docs" } });
                assert.equal(sharedAtt.ok, true, `shared attach must succeed with ${label}`);
                const sharedDesc = await provider.describeForSandbox({
                    owner: BOB, profileId: "lin", profileRevision: "r1",
                    target: { lifetime: "dedicated", sandboxId: "sb-1", sessionId: "s-1", rootSessionId: "s-1", workspace: { schema: 1, root: "shared", folder: "docs" }, defaults: null },
                    signal: new AbortController().signal,
                });
                assert.equal(sharedDesc.ok, true, `shared describe must succeed with ${label}`);

                // Bound `wintrial` REFUSES non-conforming marker across attach, describe, and mint
                const winAtt = await provider.ensureAttached({ sessionId: "s-c", owner: CAROL, workspace: { root: "wintrial", folder: "carol/trial1" } });
                assert.equal(winAtt.ok, false, `wintrial attach must refuse ${label}`);
                assert.equal(winAtt.code, "WORKSPACE_FORBIDDEN");
                const winDesc = await provider.describeForSandbox({
                    owner: CAROL, profileId: "win", profileRevision: "w1",
                    target: { lifetime: "dedicated", sandboxId: "sb-w", sessionId: "s-c", rootSessionId: "s-c", workspace: { schema: 1, root: "wintrial", folder: "carol/trial1" }, defaults: null },
                    signal: new AbortController().signal,
                });
                assert.equal(winDesc.ok, false, `wintrial describe must refuse ${label}`);
                assert.equal(winDesc.code, "WORKSPACE_FORBIDDEN");
                const winMint = await fetch(`${url}/v1/refs/mint`, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                    body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL }),
                });
                assert.equal(winMint.status, 403, `wintrial mint must refuse ${label}`);
            } finally {
                await service.close();
            }
        }
        fs.rmSync(fx.base, { recursive: true, force: true });
    });

    it("Q16: mapped folder in NFC accepts exact NFC and rejects NFD form of the same name", { skip: linuxOnlyNfcNfd }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const nfcFolder = "carol/caf\u00e9";
        const nfdFolder = "carol/cafe\u0301";
        fs.mkdirSync(path.join(fx.wintrialRoot, nfcFolder), { recursive: true });
        fs.mkdirSync(path.join(fx.wintrialRoot, nfdFolder), { recursive: true });

        const provider = createPlainRootProvider({
            roots: [{ name: "wintrial", path: fx.wintrialRoot, ownerFolders: { "dev:carol": nfcFolder } }],
            ownerBoundMarkerUid: TEST_MARKER_UID,
        });
        try {
            const ok = await provider.ensureAttached({ sessionId: "s-c", owner: CAROL, workspace: { root: "wintrial", folder: nfcFolder } });
            assert.equal(ok.ok, true);
            const bad = await provider.ensureAttached({ sessionId: "s-c", owner: CAROL, workspace: { root: "wintrial", folder: nfdFolder } });
            assert.equal(bad.ok, false);
            assert.equal(bad.code, "WORKSPACE_FORBIDDEN");
        } finally {
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q17: missing catalog (getCatalog returns null or lacks getSession) returns retryable WORKSPACE_ATTACH_FAILED with retryAfterMs", async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        try {
            for (const getCatalog of [() => null, () => undefined, () => ({})]) {
                const provider = createPlainRootProvider({
                    roots: [{ name: "wintrial", path: fx.wintrialRoot, ownerFolders: WINTRIAL_MAP }],
                    getCatalog,
                });
                const res = await provider.ensureAttached({
                    sessionId: "sess-carol",
                    owner: CAROL,
                    workspace: { root: "wintrial", folder: "carol/trial1" },
                });
                assert.equal(res.ok, false);
                assert.equal(res.code, "WORKSPACE_ATTACH_FAILED");
                assert.equal(typeof res.retryAfterMs, "number");
            }
        } finally {
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });
});

describe("Q18, Q19, Q21, Q22, Q23, Q24: Single-in-flight + 5 s cache, non-root uid, per-ref unavailable, warning dedup, env-gated wrapper, and post-await ref re-read", () => {
    it("Q18 + Q27: hung wintrial marker keeps at most one lstat in flight, logs once on entering/leaving hung state, answers 503 immediately once hung, never starves shared mints, and caches healthy classifications (~5 s)", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q18";
        const hostToken = "host-q18";
        let wintrialMarkerCalls = 0;
        let sharedMarkerCalls = 0;
        let releaseWintrialHang = null;
        let hangWintrial = true;

        const service = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state-q18.json"),
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            markerLstatTimeoutMs: 2_000,
            markerCacheTtlMs: 5_000,
            markerLstatImpl: async (p) => {
                if (p === path.join(fx.wintrialRoot, OWNER_BOUND_MARKER_FILE)) {
                    wintrialMarkerCalls += 1;
                    if (hangWintrial) {
                        await new Promise((resolve) => { releaseWintrialHang = resolve; });
                    }
                    return fs.promises.lstat(p);
                }
                if (p === path.join(fx.sharedRoot, OWNER_BOUND_MARKER_FILE)) {
                    sharedMarkerCalls += 1;
                }
                return fs.promises.lstat(p);
            },
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            }),
        });
        const url = await service.listen(0, "127.0.0.1");

        const errLogs = [];
        const warnLogs = [];
        const origErr = console.error;
        const origWarn = console.warn;
        console.error = (...args) => errLogs.push(args.join(" "));
        console.warn = (...args) => warnLogs.push(args.join(" "));

        try {
            const mintWintrial = () => fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL }),
            });
            const mintShared = () => fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
            });

            // Fire 6 concurrent wintrial mints against a hung mount + a concurrent shared mint
            const batch = Promise.all(Array.from({ length: 6 }, () => mintWintrial()));
            const sharedRes = await mintShared();
            assert.equal(sharedRes.status, 200, "shared mint must complete while wintrial is hung");

            const winResults = await batch;
            for (const r of winResults) {
                assert.equal(r.status, 503);
                assert.equal((await r.json()).error?.code, "WORKSPACE_UNAVAILABLE");
            }
            assert.equal(wintrialMarkerCalls, 1, "hung wintrial must invoke marker lstat at most ONCE across 6 concurrent mints");

            // While the first lstat is still hung, a 7th mint answers 503 immediately (< 1 s) without launching another lstat
            const tFast = Date.now();
            const seventh = await mintWintrial();
            assert.equal(seventh.status, 503);
            assert.equal(Date.now() - tFast < 1_000, true, "subsequent wintrial mint while hung must return 503 at once");
            assert.equal(wintrialMarkerCalls, 1);

            // Q27: Exactly ONE HUNG enter log across all 7 failing calls, with ISO start time
            const hungEnters = errLogs.filter((l) => l.includes("[repo-service] HUNG"));
            assert.equal(hungEnters.length, 1, `expected exactly 1 HUNG log, got ${hungEnters.length}`);
            assert.match(hungEnters[0], /entered hung state at \d{4}-\d{2}-\d{2}T/);

            // Release the hung lstat -> logs RECOVERED once (Q27), recovers, and caches marker classification for ~5 s
            hangWintrial = false;
            if (releaseWintrialHang) releaseWintrialHang();
            await new Promise((r) => setTimeout(r, 30));

            const recoveredLogs = warnLogs.filter((l) => l.includes("[repo-service] RECOVERED"));
            assert.equal(recoveredLogs.length, 1, `expected exactly 1 RECOVERED log, got ${recoveredLogs.length}`);
            assert.match(recoveredLogs[0], /hung since \d{4}-\d{2}-\d{2}T/);

            const ok1 = await mintWintrial();
            const ok2 = await mintWintrial();
            const ok3 = await mintWintrial();
            assert.equal(ok1.status, 200);
            assert.equal(ok2.status, 200);
            assert.equal(ok3.status, 200);
            assert.equal(wintrialMarkerCalls <= 2, true, `5 s marker cache must coalesce repeated healthy mints (calls=${wintrialMarkerCalls})`);
            // Repeated shared mints also hit the 5 s classification cache
            await mintShared();
            await mintShared();
            assert.equal(sharedMarkerCalls, 1, "shared healthy classification should be cached for 5 s");
        } finally {
            console.error = origErr;
            console.warn = origWarn;
            if (releaseWintrialHang) releaseWintrialHang();
            await service.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q25: hung async folder walk on owner-bound wintrial never blocks event loop, keeps at most one walk in flight, and lets shared mint + GET /v1/clones answer", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q25";
        const hostToken = "host-q25";
        const carolTrialPath = path.join(fx.wintrialRoot, "carol", "trial1");
        let walkHangCalls = 0;
        let releaseWalkHang = null;

        const service = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state-q25.json"),
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            markerLstatTimeoutMs: 2_000,
            markerCacheTtlMs: 5_000,
            markerLstatImpl: async (p) => {
                // Marker lstat succeeds (even cached), while walking carol/trial1 hangs!
                if (p === carolTrialPath) {
                    walkHangCalls += 1;
                    await new Promise((resolve) => { releaseWalkHang = resolve; });
                }
                return fs.promises.lstat(p);
            },
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            }),
        });
        const url = await service.listen(0, "127.0.0.1");

        try {
            const mintWintrial = () => fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL }),
            });

            // Fire 6 concurrent wintrial mints whose marker passes but whose folder walk hangs
            const batch = Promise.all(Array.from({ length: 6 }, () => mintWintrial()));

            // Concurrent shared mint AND GET /v1/clones MUST still answer without blocking the event loop
            const t0 = Date.now();
            const [sharedRes, clonesRes] = await Promise.all([
                fetch(`${url}/v1/refs/mint`, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                    body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
                }),
                fetch(`${url}/v1/clones?rootSessionId=s-q25`),
            ]);
            const elapsedMs = Date.now() - t0;
            assert.equal(sharedRes.status, 200, "shared mint must still answer during hung wintrial walk");
            assert.equal(clonesRes.status, 200, "GET /v1/clones must still answer during hung wintrial walk");
            assert.equal(elapsedMs < 1_000, true, `event loop must not stall on hung wintrial walk (${elapsedMs} ms)`);

            const results = await batch;
            for (const r of results) {
                assert.equal(r.status, 503);
                assert.equal((await r.json()).error?.code, "WORKSPACE_UNAVAILABLE");
            }
            assert.equal(walkHangCalls, 1, "at most ONE walk lstat may run in flight for wintrial");

            // 7th mint while hung answers 503 at once (< 1 s)
            const tFast = Date.now();
            const seventh = await mintWintrial();
            assert.equal(seventh.status, 503);
            assert.equal(Date.now() - tFast < 1_000, true);
            assert.equal(walkHangCalls, 1);
        } finally {
            if (releaseWalkHang) releaseWalkHang();
            await service.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q28: revokeRef persists deletion to stateFile so revoked ref stays missing after service restart", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const stateFile = path.join(fx.base, "state-q28.json");
        const mintToken = "mint-q28";
        const hostToken = "host-q28";
        const extraRoots = extraRootsFromEnv({
            TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
            PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
        });

        const svc1 = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile,
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            extraRoots,
        });
        const url1 = await svc1.listen(0, "127.0.0.1");
        let carolRef;
        try {
            const minted = await fetch(`${url1}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL }),
            });
            assert.equal(minted.status, 200);
            carolRef = (await minted.json()).sourceRef;
            assert.equal(svc1.revokeRef(carolRef), true);
        } finally {
            await svc1.close();
        }

        // Restart service on the SAME stateFile -> carolRef MUST stay missing!
        const svc2 = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile,
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            extraRoots,
        });
        const url2 = await svc2.listen(0, "127.0.0.1");
        try {
            const res = await fetch(`${url2}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [carolRef] }),
            });
            assert.equal(res.status, 200);
            const body = await res.json();
            assert.equal(body.resolved[carolRef], undefined);
            assert.equal(body.missing.includes(carolRef), true);
        } finally {
            await svc2.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q22: non-conforming marker on unbound shared warns once per root per change (keyed on dev, ino, mode, uid)", { skip: linuxOnlyMarkerUid }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: false });
        const mintToken = "mint-q22";
        let currentStat = { dev: 7, ino: 1001, uid: 1000, mode: 0o100644, isFile: () => true };

        const service = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state-q22.json"),
            refMintToken: mintToken,
            markerCacheTtlMs: 0,
            markerLstatImpl: async () => currentStat,
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot}`,
            }),
        });
        const url = await service.listen(0, "127.0.0.1");

        let probeStat = { dev: 7, ino: 2001, uid: 1000, mode: 0o100644 };
        const provider = createPlainRootProvider({
            roots: [{ name: "shared", path: fx.sharedRoot }],
            probeOutOfProcess: async (_rootPath, folder) => ({
                marker: "ok",
                ownerBound: { status: "nonconforming", reason: `uid ${probeStat.uid} !== 0`, ...probeStat },
                rel: folder,
                hasSymlink: false,
            }),
        });

        const warns = [];
        const origWarn = console.warn;
        console.warn = (...args) => warns.push(args.join(" "));
        try {
            // 10 mints with the same (dev, ino, mode, uid) -> exactly 1 repo-service warning
            for (let i = 0; i < 10; i += 1) {
                const res = await fetch(`${url}/v1/refs/mint`, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                    body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
                });
                assert.equal(res.status, 200);
            }
            assert.equal(warns.filter((w) => w.includes("[repo-service]")).length, 1);

            // Change inode -> 1 additional repo-service warning
            currentStat = { dev: 7, ino: 1002, uid: 1000, mode: 0o100644, isFile: () => true };
            await fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
            });
            assert.equal(warns.filter((w) => w.includes("[repo-service]")).length, 2);

            // 10 provider attaches with the same (dev, ino, mode, uid) -> exactly 1 provider warning
            for (let i = 0; i < 10; i += 1) {
                const att = await provider.ensureAttached({ sessionId: "s-1", owner: BOB, workspace: { root: "shared", folder: "docs" } });
                assert.equal(att.ok, true);
            }
            assert.equal(warns.filter((w) => w.includes("[repo-workspaces]")).length, 1);

            // Change mode -> 1 additional provider warning
            probeStat = { dev: 7, ino: 2001, uid: 1000, mode: 0o100664 };
            await provider.ensureAttached({ sessionId: "s-1", owner: BOB, workspace: { root: "shared", folder: "docs" } });
            assert.equal(warns.filter((w) => w.includes("[repo-workspaces]")).length, 2);
        } finally {
            console.warn = origWarn;
            await service.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q24: ref vanished/revoked during slow marker await in /v1/refs/resolve is reported as missing, not resolved", { skip: linuxOnlyPosixRoots }, async () => {
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q24";
        const hostToken = "host-q24";
        let slowNext = false;
        let onSlowEntered = null;
        let releaseSlow = null;

        const service = createRepoService({
            root: fx.gitRoot,
            rootName: "git",
            repos: {},
            stateFile: path.join(fx.base, "state-q24.json"),
            hostToken,
            refMintToken: mintToken,
            ownerBoundMarkerUid: TEST_MARKER_UID,
            markerCacheTtlMs: 0,
            markerLstatImpl: async (p) => {
                if (slowNext) {
                    slowNext = false;
                    if (onSlowEntered) onSlowEntered();
                    await new Promise((resolve) => { releaseSlow = resolve; });
                }
                return fs.promises.lstat(p);
            },
            extraRoots: extraRootsFromEnv({
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            }),
        });
        const url = await service.listen(0, "127.0.0.1");

        try {
            const minted = await fetch(`${url}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL }),
            });
            assert.equal(minted.status, 200);
            const carolRef = (await minted.json()).sourceRef;

            const entered = new Promise((resolve) => { onSlowEntered = resolve; });
            slowNext = true;
            const resolvePromise = fetch(`${url}/v1/refs/resolve`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
                body: JSON.stringify({ refs: [carolRef] }),
            });
            await entered;

            // Remove the ref while resolve is paused on the marker await
            assert.equal(service.revokeRef(carolRef), true);
            releaseSlow();

            const res = await resolvePromise;
            assert.equal(res.status, 200);
            const body = await res.json();
            assert.equal(body.resolved[carolRef], undefined);
            assert.equal(body.missing.includes(carolRef), true);
        } finally {
            if (releaseSlow) releaseSlow();
            await service.close();
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });

    it("Q23: lab wrapper smoke test runs when TSBX_LAB_WRAPPER_PATH is set and skips visibly when unset", async (t) => {
        const wrapperPath = process.env.TSBX_LAB_WRAPPER_PATH;
        if (!wrapperPath) {
            t.skip("TSBX_LAB_WRAPPER_PATH is not set; skipping lab wrapper smoke test");
            return;
        }
        assert.equal(fs.existsSync(wrapperPath), true, `TSBX_LAB_WRAPPER_PATH does not exist: ${wrapperPath}`);
        const fx = setupTrialFixture({ ownerBoundMarker: true });
        const mintToken = "mint-q23-wrapper";
        const hostToken = "host-q23-wrapper";
        const child = spawn(process.execPath, [wrapperPath], {
            env: {
                PATH: process.env.PATH,
                TSBX_REPO_SERVICE_MODULE: REPO_SERVICE_PATH,
                REPO_SERVICE_ROOT: fx.gitRoot,
                REPO_SERVICE_ROOT_NAME: "git",
                REPO_SERVICE_REPOS: "{}",
                REPO_SERVICE_STATE_FILE: path.join(fx.base, "state-wrapper.json"),
                REPO_SERVICE_HOST: "127.0.0.1",
                REPO_SERVICE_PORT: "0",
                REPO_SERVICE_REFRESH_S: "0",
                TSBX_REPO_SERVICE_HOST_TOKEN: hostToken,
                REPO_SERVICE_MINT_TOKEN: mintToken,
                TSBX_REPO_EXTRA_ROOTS: `shared=${fx.sharedRoot},wintrial=${fx.wintrialRoot}`,
                PS_PLAIN_ROOT_OWNERS: JSON.stringify({ wintrial: WINTRIAL_MAP }),
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "", stderr = "";
        child.stdout.on("data", (d) => { stdout += String(d); });
        child.stderr.on("data", (d) => { stderr += String(d); });
        try {
            let serviceUrl = null;
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline) {
                const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
                if (m) { serviceUrl = m[1]; break; }
                if (child.exitCode !== null) assert.fail(`wrapper exited ${child.exitCode}: ${stderr}`);
                await new Promise((r) => setTimeout(r, 50));
            }
            assert.ok(serviceUrl, `wrapper did not print listening url: ${stdout} ${stderr}`);

            const sharedRes = await fetch(`${serviceUrl}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "shared", rootName: "shared", relativePath: "docs" }),
            });
            assert.equal(sharedRes.status, 200);

            const bobRes = await fetch(`${serviceUrl}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: BOB }),
            });
            assert.equal(bobRes.status, 403);

            const carolRes = await fetch(`${serviceUrl}/v1/refs/mint`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${mintToken}` },
                body: JSON.stringify({ kind: "plain", rootName: "wintrial", relativePath: "carol/trial1", owner: CAROL }),
            });
            // Production wrapper enforces uid === 0: as root carol succeeds (200); as non-root uid != 0 refuses (403).
            assert.equal(carolRes.status, TEST_MARKER_UID === 0 ? 200 : 403);
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGTERM");
                await new Promise((r) => child.once("exit", r));
            }
            fs.rmSync(fx.base, { recursive: true, force: true });
        }
    });
});
