/**
 * New folders for a running Dedicated sandbox, on real PostgreSQL 16.
 *
 * A pod keeps its mounts. The first command with the new folders stops the running pod, waits for the stop, and starts
 * the next pod with the new folders. The provider here keeps the folders of its first start and refuses others, as a
 * provider with real pods does.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxFolderChange.tla
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
    computeToolsSandboxWorkspaceRevision,
} from "../../dist/index.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 90_000;
const OWNER = { provider: "dev", subject: "alice", displayName: "Alice" };
const PROVIDER_ID = "fake-fixed-mounts";
const CATALOG_TOOLS = [{ name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } }];
const CATALOG = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "v2"),
    digest: computeToolsSandboxCatalogDigest(CATALOG_TOOLS),
    tools: CATALOG_TOOLS,
};

function folders(name) {
    return {
        workspaceRef: `ws:${name}`,
        revision: `mounts-${name}`,
        folders: [{ name: "work", sourceRef: `src:${name}`, checkoutRef: `chk:${name}`, readOnly: false, required: true }],
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

const DOCS = { name: "docs", sourceRef: "src:docs", checkoutRef: "chk:docs", readOnly: false, required: false };
const HOME = { name: "home", sourceRef: "src:home", checkoutRef: null, readOnly: false, required: false };
/** The work folder with the optional folders that are here now. The session asked for `docs` and `home`. */
function withOptional(...here) {
    const work = folders("clone");
    const all = [...work.folders, ...here];
    const asked = [{ name: "docs", root: "git", folder: "docs" }, { name: "home", root: "home", folder: "users/a" }];
    return { ...work, folders: all, revision: computeToolsSandboxWorkspaceRevision({ folders: all, asked }) };
}

/** One session with its own sandbox, a provider with fixed mounts, and a clean-up that runs only when it is asked to. */
async function rig(env, { wake = true, jobTreeState = "exited", startTakes = 0, dispatcher = {} } = {}) {
    const catalog = await createCatalog(env);
    const pods = new Map();
    const runs = [];
    const requests = [];
    const starts = [];
    const wakes = [];
    let failNextStart = null;
    let loseNextStart = false;
    const provider = {
        id: PROVIDER_ID,
        async listProfiles() {
            return [{
                profileId: "proc-runtime24", revision: "r1", label: "Fixed mounts", accessSummary: "isolated",
                modes: ["shared", "dedicated"], available: true, programs: ["bash"], supportsBackground: true, idleTimeoutSeconds: 60,
            }];
        },
        async acquire(req) {
            requests.push(req);
            const allocationId = req.binding.allocationId;
            if (!pods.has(allocationId)) {
                if (failNextStart) {
                    const error = failNextStart;
                    failNextStart = null;
                    throw error;
                }
                pods.set(allocationId, req.workspace?.revision ?? null);
                starts.push(allocationId);
                if (startTakes) await new Promise((done) => setTimeout(done, startTakes));
                if (loseNextStart) {
                    loseNextStart = false;
                    throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "The Worker is gone." });
                }
            }
            const mounted = pods.get(allocationId);
            if (req.intent !== "reconcile" && mounted !== (req.workspace?.revision ?? null)) {
                throw new ToolsSandboxProviderError({
                    code: "WORKSPACE_UNAVAILABLE", retryable: true,
                    message: "The folders of this session changed. The sandbox gets the new ones at its next start: with the next command of the agent, or after it stopped by itself.",
                });
            }
            return {
                kind: "managed", startId: `start-${allocationId}`, workspaceRevision: mounted, catalogDigest: req.catalog.digest,
                sandbox: {
                    async invoke(call) {
                        const locks = (await catalog.listCheckoutWriterLeases()).map((lease) => lease.checkoutRef).sort();
                        runs.push({ callId: call.callId, allocationId, mounted, locks });
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState };
                    },
                    async lookup(ref) {
                        return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState } };
                    },
                    async cancel() { return { accepted: true }; },
                    async readOutput() { return { data: "", eof: true }; },
                },
            };
        },
        async releaseSession() {}, async release() {},
        async stop(req) { pods.delete(req.binding.allocationId); },
    };
    const processor = new ToolsSandboxCleanupProcessor({
        catalog, getProvider: (id) => (id === PROVIDER_ID ? provider : null), listLocalProviderIds: () => [PROVIDER_ID], workerId: "w-clean",
    });
    const registry = new ToolsSandboxProviderRegistry();
    registry.register(provider);
    const worker = (ownerId) => new ToolsSandboxDispatcher({
        providers: registry.asReadOnlyView(),
        authority: createCmsToolsSandboxAuthorityStore(catalog),
        journal: createCmsManagedToolCallJournalStore(catalog),
        writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
        ownerId,
        releaseStoppedSandbox: (sandboxId) => {
            wakes.push(sandboxId);
            if (wake) processor.processOnce({ sandboxId, limit: 1, ownerToken: crypto.randomUUID() }).catch(() => {});
        },
        ...dispatcher,
    });
    const session = async (parentSessionId) => {
        const sessionId = crypto.randomUUID();
        await catalog.createSession(sessionId, {
            model: "fixture-scripted:fixture-model", owner: OWNER, ...(parentSessionId ? { parentSessionId } : {}),
            toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            resolvedToolsSandboxProfile: { providerId: PROVIDER_ID, profileId: "proc-runtime24", profileRevision: "r1" },
        });
        const { sandboxId } = await catalog.requireSessionSandboxBinding(sessionId);
        return {
            sessionId, sandboxId,
            sandbox: () => catalog.getToolsSandbox(sandboxId),
        };
    };
    let calls = 0;
    const run = (dispatcherOf, { sessionId }, workspace, role = "agent") => {
        const id = `c${++calls}`;
        return dispatcherOf.invoke({
            sessionId, role, callId: id, turnId: `t-${id}`, sourceCallId: `s-${id}`,
            name: "bash", arguments: { command: id }, executionClass: "write", catalog: CATALOG, workspace,
        });
    };
    return {
        catalog, pods, runs, requests, starts, wakes, processor, worker, session, run,
        failNextStart: (error) => { failNextStart = error; },
        /** The pod starts, but the Worker is gone before it can note that. */
        loseNextStart: () => { loseNextStart = true; },
    };
}

describe("New folders for a running Dedicated sandbox", () => {
    it("the first command with the new folders stops the pod, and runs in the next one", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(w, s, folders("home"));
            const result = await r.run(w, s, folders("clone"));

            expect(result.exitCode).toBe(0);
            expect(r.runs.map((x) => x.mounted)).toEqual(["mounts-home", "mounts-clone"]);
            expect(r.runs[1].allocationId).not.toBe(r.runs[0].allocationId);
            expect([...r.pods.values()], "only the new pod is left").toEqual(["mounts-clone"]);
            expect(await s.sandbox()).toMatchObject({ computeState: "running", workspaceRevision: "mounts-clone" });
            expect(r.wakes, "the stop does not wait for the Cleanup run").toEqual([s.sandboxId]);
        } finally {
            await r.catalog.close();
        }
    });

    it("commands with the same folders keep the pod", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(w, s, folders("home"));
            await r.run(w, s, folders("home"));
            expect(new Set(r.runs.map((x) => x.allocationId)).size).toBe(1);
            expect(r.wakes).toEqual([]);
        } finally {
            await r.catalog.close();
        }
    });

    it("two commands of one turn see the difference at the same time: one stop, one new pod, each command runs once", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(w, s, folders("home"));
            const [first, second] = await Promise.all([r.run(w, s, folders("clone")), r.run(w, s, folders("clone"))]);
            expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
            const after = r.runs.slice(1);
            expect(after.map((x) => x.mounted)).toEqual(["mounts-clone", "mounts-clone"]);
            expect(new Set(after.map((x) => x.allocationId)).size).toBe(1);
            expect(new Set(after.map((x) => x.callId)).size).toBe(2);
            expect(r.wakes).toHaveLength(1);
        } finally {
            await r.catalog.close();
        }
    });

    it("commands of two Workers see the difference at the same time: the pod restarts once", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            await r.run(r.worker("w1"), s, folders("home"));
            const results = await Promise.allSettled(["w1", "w2"].map((name) => r.run(r.worker(name), s, folders("clone"))));
            const after = r.runs.slice(1);
            expect(results.filter((x) => x.status === "fulfilled").length, "one Worker can lose its place to the other").toBe(after.length);
            expect(after.length).toBeGreaterThan(0);
            expect(new Set(after.map((x) => `${x.mounted} ${x.allocationId}`)).size).toBe(1);
            expect(r.wakes).toHaveLength(1);
        } finally {
            await r.catalog.close();
        }
    });

    it("another Worker goes on when the first one is gone between the stop and the new start", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv(), { wake: false, dispatcher: { acquireStoppingMaxWaitMs: 200, acquireStoppingPollMs: 20 } });
        try {
            const s = await r.session();
            await r.run(r.worker("w1"), s, folders("home"));
            await expect(r.run(r.worker("w1"), s, folders("clone"))).rejects.toMatchObject({ code: "SANDBOX_BUSY", retryable: true });
            expect((await s.sandbox()).computeState).toBe("stopping");
            await r.processor.processOnce();
            const w2 = r.worker("w2");
            await r.run(w2, s, folders("clone"));
            expect(r.runs.map((x) => x.mounted)).toEqual(["mounts-home", "mounts-clone"]);
        } finally {
            await r.catalog.close();
        }
    });

    it("a command that still runs in the background is not killed: the new command is refused, and works after its end", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv(), { jobTreeState: "running" });
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(w, s, folders("home"));
            await expect(r.run(w, s, folders("clone"))).rejects.toMatchObject({
                code: "WORKSPACE_BUSY", message: expect.stringContaining("a command still runs in it"),
            });
            expect(await s.sandbox()).toMatchObject({ computeState: "running", workspaceRevision: "mounts-home" });
            await r.catalog.pool.query(`UPDATE "${getEnv().cmsSchema}".managed_tool_calls SET job_tree_state = 'exited' WHERE sandbox_id = $1`, [s.sandboxId]);
            await r.catalog.pool.query(`DELETE FROM "${getEnv().cmsSchema}".checkout_writer_leases WHERE sandbox_id = $1`, [s.sandboxId]);
            await r.run(w, s, folders("clone"));
            expect(r.runs.at(-1).mounted).toBe("mounts-clone");
        } finally {
            await r.catalog.close();
        }
    });

    it("an operator's change of the mounts restarts the pod, without a change of the session's folders", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(w, s, folders("home"));
            await r.run(w, s, { ...folders("home"), revision: "mounts-home-read-only" });
            expect(r.runs.map((x) => x.mounted)).toEqual(["mounts-home", "mounts-home-read-only"]);
        } finally {
            await r.catalog.close();
        }
    });

    it("the new pod does not start: the command says so, and the next command starts it with the new folders", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(w, s, folders("home"));
            r.failNextStart(new ToolsSandboxProviderError({ code: "PROFILE_UNAVAILABLE", retryable: false, message: "No node has room for the sandbox." }));
            await expect(r.run(w, s, folders("clone"))).rejects.toMatchObject({ message: expect.stringContaining("No node has room") });
            await r.run(w, s, folders("clone"));
            expect(r.runs.map((x) => x.mounted)).toEqual(["mounts-home", "mounts-clone"]);
        } finally {
            await r.catalog.close();
        }
    });

    it("a Worker is lost while the pod starts: the pod with the old folders does not stay", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            const w = r.worker("w1");
            r.loseNextStart();
            await expect(r.run(r.worker("w0"), s, folders("home"))).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
            expect(await s.sandbox()).toMatchObject({ computeState: "starting", workspaceRevision: "mounts-home" });
            await r.run(w, s, folders("clone"));
            expect(r.runs.at(-1).mounted).toBe("mounts-clone");
            expect([...r.pods.values()]).toEqual(["mounts-clone"]);
        } finally {
            await r.catalog.close();
        }
    });

    it("the folders go back while the stop runs: the session ends up in a pod with the folders of now", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv(), { wake: false });
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(w, s, folders("home"));
            const late = r.run(w, s, folders("clone"));
            late.catch(() => {});
            await expect.poll(async () => (await s.sandbox()).computeState, { timeout: 10_000 }).toBe("stopping");
            const cleanup = setInterval(() => { r.processor.processOnce().catch(() => {}); }, 100);
            try {
                await late.catch(() => {});
                await r.run(w, s, folders("home"));
            } finally {
                clearInterval(cleanup);
            }
            expect(r.runs.at(-1).mounted).toBe("mounts-home");
            expect(await s.sandbox()).toMatchObject({ computeState: "running", workspaceRevision: "mounts-home" });
            expect([...r.pods.values()]).toEqual(["mounts-home"]);
        } finally {
            await r.catalog.close();
        }
    });

    it("the portal never stops a pod for other folders, and the provider gets no call", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            await r.run(r.worker("w1"), s, folders("home"));
            const asked = r.requests.length;
            await expect(r.run(r.worker("portal"), s, folders("clone"), "control")).rejects.toMatchObject({
                code: "SANDBOX_BUSY",
                message: "The sandbox still has the old folders. It gets the new ones with the next command of the agent, so ask the agent to run one.",
            });
            expect(r.requests).toHaveLength(asked);
            expect(await s.sandbox()).toMatchObject({ computeState: "running", workspaceRevision: "mounts-home" });
            expect(r.wakes).toEqual([]);
        } finally {
            await r.catalog.close();
        }
    });

    it("a late command of the portal starts a stopped pod with the old folders: the agent's next command restarts it once", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(r.worker("portal"), s, folders("home"), "control");
            await r.run(w, s, folders("clone"));
            await r.run(w, s, folders("clone"));
            expect(r.runs.map((x) => x.mounted)).toEqual(["mounts-home", "mounts-clone", "mounts-clone"]);
            expect(r.wakes).toHaveLength(1);
        } finally {
            await r.catalog.close();
        }
    });

    it("a sub-agent with its own sandbox keeps its pod when the parent moves", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const parent = await r.session();
            const child = await r.session(parent.sessionId);
            expect(child.sandboxId).not.toBe(parent.sandboxId);
            const w = r.worker("w1");
            await r.run(w, parent, folders("home"));
            await r.run(w, child, folders("home"));
            const before = (await child.sandbox()).allocationId;
            await r.run(w, parent, folders("clone"));
            await r.run(w, child, folders("home"));
            expect((await child.sandbox()).allocationId).toBe(before);
            expect(r.wakes).toEqual([parent.sandboxId]);
        } finally {
            await r.catalog.close();
        }
    });
});

describe("Optional folders that come and go while a pod runs", () => {
    const names = (r) => r.requests.at(-1).workspace.folders.map((folder) => folder.name);

    it("one goes away: the pod goes on with the folders of its start, and a command still locks the one that is away", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            await r.run(r.worker("w1"), s, withOptional(DOCS, HOME));
            // Another Worker connects to the same pod, while nobody can describe `docs`.
            await r.run(r.worker("w2"), s, withOptional(HOME));
            expect(names(r)).toEqual(["work", "docs", "home"]);
            expect(r.runs.map((x) => x.locks), "the pod still has docs").toEqual([["chk:clone", "chk:docs"], ["chk:clone", "chk:docs"]]);
            expect(new Set(r.runs.map((x) => x.allocationId)).size, "one pod").toBe(1);
            expect((await s.sandbox()).podWorkspace.folders.map((folder) => folder.name)).toEqual(["work", "docs", "home"]);
            expect(r.wakes).toEqual([]);
        } finally {
            await r.catalog.close();
        }
    });

    it("one comes back: a Dedicated pod starts again with it, but not while a command runs in it", { timeout: TIMEOUT }, async () => {
        for (const jobTreeState of ["exited", "running"]) {
            const r = await rig(getEnv(), { jobTreeState });
            try {
                const s = await r.session();
                const w = r.worker("w1");
                await r.run(w, s, withOptional(HOME));
                expect((await r.run(w, s, withOptional(DOCS, HOME))).exitCode, "no command is refused").toBe(0);
                expect(names(r)).toEqual(jobTreeState === "exited" ? ["work", "docs", "home"] : ["work", "home"]);
                expect(new Set(r.runs.map((x) => x.allocationId)).size).toBe(jobTreeState === "exited" ? 2 : 1);
                expect((await s.sandbox()).podWorkspace.folders.map((folder) => folder.name)).toEqual(names(r));
            } finally {
                await r.catalog.close();
            }
        }
    });

    it("one comes back while a command runs in the pod: the first command after its end gets a new pod with the folder", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv(), { jobTreeState: "running" });
        try {
            const s = await r.session();
            const w = r.worker("w1");
            const allocations = () => r.runs.map((x) => x.allocationId);
            await r.run(w, s, withOptional(HOME));
            await Promise.all([r.run(w, s, withOptional(DOCS, HOME)), r.run(w, s, withOptional(DOCS, HOME))]);
            expect(new Set(allocations()).size, "the pod stays while the command runs").toBe(1);
            expect(new Set(r.requests.map((x) => x.member.leaseEpoch)).size, "the running command keeps its channel").toBe(1);
            await r.catalog.pool.query(`UPDATE "${getEnv().cmsSchema}".managed_tool_calls SET job_tree_state = 'exited' WHERE sandbox_id = $1`, [s.sandboxId]);
            await r.catalog.pool.query(`DELETE FROM "${getEnv().cmsSchema}".checkout_writer_leases WHERE sandbox_id = $1`, [s.sandboxId]);
            await r.run(w, s, withOptional(DOCS, HOME));
            expect([names(r), new Set(allocations()).size]).toEqual([["work", "docs", "home"], 2]);
            const acquires = r.requests.length;
            await r.catalog.pool.query(`UPDATE "${getEnv().cmsSchema}".managed_tool_calls SET job_tree_state = 'exited' WHERE sandbox_id = $1`, [s.sandboxId]);
            await r.run(w, s, withOptional(HOME));
            await r.run(w, s, withOptional(DOCS, HOME));
            expect([r.requests.length, new Set(allocations()).size], "a pod that has every folder is not asked for again").toEqual([acquires, 2]);
        } finally {
            await r.catalog.close();
        }
    });

    it("the portal goes on in the pod too, whatever came or went", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            await r.run(r.worker("w1"), s, withOptional(HOME));
            for (const now of [withOptional(DOCS, HOME), withOptional(), withOptional(DOCS)]) {
                expect((await r.run(r.worker("portal"), s, now, "control")).exitCode).toBe(0);
                expect(names(r)).toEqual(["work", "home"]);
            }
            expect(r.wakes).toEqual([]);
        } finally {
            await r.catalog.close();
        }
    });

    it("a pod that still starts does not wait for a folder that is away: the next command starts it without", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            r.loseNextStart();
            await expect(r.run(r.worker("w0"), s, withOptional(DOCS))).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
            await r.run(r.worker("w1"), s, withOptional());
            expect(names(r)).toEqual(["work"]);
            expect(r.pods.size).toBe(1);
        } finally {
            await r.catalog.close();
        }
    });

    it("two commands saw a folder here and away while the pod starts: they do not stop each other's start again and again", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv(), { startTakes: 400 });
        try {
            const s = await r.session();
            const w = r.worker("w1");
            const results = await Promise.all([
                r.run(w, s, withOptional(DOCS)), r.run(w, s, withOptional()), r.run(r.worker("portal"), s, withOptional(DOCS), "control").catch(() => ({ exitCode: 0 })),
            ]);
            expect(results.map((result) => result.exitCode)).toEqual([0, 0, 0]);
            expect(r.starts.length).toBeLessThanOrEqual(3);
        } finally {
            await r.catalog.close();
        }
    });

    it("the person asks for other optional folders: the pod starts again, as before", { timeout: TIMEOUT }, async () => {
        const r = await rig(getEnv());
        try {
            const s = await r.session();
            const w = r.worker("w1");
            await r.run(w, s, withOptional(HOME));
            const work = folders("clone");
            const all = [...work.folders, HOME];
            await r.run(w, s, { ...work, folders: all, revision: computeToolsSandboxWorkspaceRevision({ folders: all, asked: [{ name: "home", root: "home", folder: "users/a" }] }) });
            expect(new Set(r.runs.map((x) => x.allocationId)).size).toBe(2);
        } finally {
            await r.catalog.close();
        }
    });
});
