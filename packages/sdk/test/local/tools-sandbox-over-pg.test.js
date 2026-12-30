/**
 * When a sandbox is over, its provider hears it, on real PostgreSQL 16: exactly one entry in the queue for each sandbox, for every way
 * to end it, and never for a stop. Only a pass of the Cleanup run sends it, after the last pod is released, until it works.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxOver.tla OverTrigger, EndSandbox, StartRefused, ReleaseSandbox
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CatalogToolsSandboxManagementStore, PgSessionCatalog, ToolsSandboxManagementService, combineWorkspaceProviders, ToolsSandboxCleanupProcessor, ToolsSandboxDispatcher, ToolsSandboxProviderError, ToolsSandboxProviderRegistry, buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest, computeToolsSandboxInputHash } from "../../dist/index.js";
import { createSystemWorkflowControl, lockSystemWorkflowControl } from "../../dist/cms.js";
import { createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../dist/tools-sandbox-journal.js";
import { describeWorkspaceForSandbox } from "../../dist/tools-sandbox-workspace.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 60_000 };
const OWNER = { provider: "dev", subject: "alice" };
const TOOLS = [{ name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } }];
const CATALOG = { ref: buildToolsSandboxCatalogRef("linux", "r1", "v2"), digest: computeToolsSandboxCatalogDigest(TOOLS), tools: TOOLS };
const AN_OLD_SWEEP = "UPDATE $S.extension_storage SET updated_at = updated_at - interval '61 seconds' WHERE extension = 'pilotswarm:sandbox-sweeps'";
const PROFILE = { providerId: "with-disks", profileId: "linux", profileRevision: "r1" };
const unconfirmed = () => new ToolsSandboxProviderError({ code: "RELEASE_UNCONFIRMED", retryable: true, message: "Not yet." });

/** A provider with a disk for each sandbox: a start makes it if it is missing, and only its release deletes it. */
async function withDisks(body) {
    const catalog = await PgSessionCatalog.create(getEnv().store, getEnv().cmsSchema);
    await catalog.initialize();
    const query = async (sql, args = []) => (await catalog.pool.query(sql.replaceAll("$S", `"${getEnv().cmsSchema}"`), args)).rows;
    const [pods, disks, programs] = [new Map(), new Set(), new Map()];
    // The limits are long, because a remote database can be slow. A test that wants one to pass makes it short.
    const x = { sweepMs: 30_000, searchMs: 30_000, minutes: 0, calls: [], left: [], got: [], podStays: false, disk: async () => {}, sweep: undefined, folders: async () => ({ ok: true }), look: () => ({ status: "notStarted" }), status: async (id) => programs.get(id) === "works" ? null : programs.get(id) === "ended" ? "failed" : "missing" };
    /** A server in the background runs until somebody ends it. */
    const cancelled = new Set();
    const server = (ref) => ({ status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: cancelled.has(ref.callId) ? "exited" : "running" } });
    const provider = {
        id: PROFILE.providerId,
        listProfiles: async () => [{ profileId: "linux", revision: "r1", label: "Linux", accessSummary: "isolated", modes: ["shared", "dedicated"], available: true, programs: ["bash"], supportsBackground: true, idleTimeoutSeconds: 600 }],
        acquire: async ({ binding: { sandboxId, allocationId }, workspace, catalog: tools }) => {
            x.got.push(workspace);
            pods.set(allocationId, sandboxId);
            disks.add(sandboxId);
            return { kind: "managed", startId: `start-${allocationId}`, workspaceRevision: workspace?.revision ?? null, catalogDigest: tools?.digest || null, sandbox: {
                invoke: async ({ callId, ref }) => ({ callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" }),
                lookup: async (ref) => x.look(ref), cancel: async (ref) => { cancelled.add(ref.callId); return { accepted: true }; }, readOutput: async () => ({ data: "", eof: true }) } };
        },
        releaseSession: async () => { if (x.memberStays) throw unconfirmed(); },
        stop: async ({ binding }) => {
            if (x.podStays === "hangs") await new Promise(() => {});
            if (x.podStays) throw unconfirmed();
            pods.delete(binding.allocationId);
        },
        release: async (request) => {
            const { sandboxId } = request.sandbox;
            x.calls.push(request.sandbox);
            expect([...pods.values()], "no pod of the sandbox is left").not.toContain(sandboxId);
            await x.disk(request);
            disks.delete(sandboxId);
        },
        sweep: async (request) => await x.sweep?.(request),
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    /** Another Worker: it knows nothing of the first one. */
    const processor = () => new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, listLocalProviderIds: () => [provider.id], sweepTimeoutMs: x.sweepMs, endSearchTimeoutMs: x.searchMs, onError: (error) => x.calls.push(error.message),
        getWorkspaceProvider: () => ({ releaseSandbox: async () => await x.folders() }),
        onSessionReleased: async ({ sessionId }) => { x.left.push(sessionId); },
        endOfProgram: async (id) => await x.status(id), now: () => new Date(Date.now() + x.minutes * 60_000) });
    const dispatcherOf = (endOfProgram) => new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority: createCmsToolsSandboxAuthorityStore(catalog, endOfProgram), journal: createCmsManagedToolCallJournalStore(catalog),
        writerLeases: createCmsCheckoutWriterLeaseStore(catalog), ownerId: "worker-1" });
    const dispatcher = dispatcherOf();
    const named = async (name = "box", workspaceSpec = null, keptBy = undefined) => {
        const { sandbox } = await catalog.reserveSharedToolsSandbox({ owner: OWNER, requestKey: randomUUID(), inputHash: computeToolsSandboxInputHash("create", { name }), name, ...PROFILE, workspaceSpec });
        return (await catalog.completeSharedToolsSandboxRetention({ sandboxId: sandbox.sandboxId, workspaceRef: `ws-${name}`, workspaceRevision: "w1", keptBy })).sandboxId;
    };
    const session = async ({ shared, id = randomUUID() } = {}) => {
        await catalog.createSession(id, { owner: OWNER, ...(shared ? { toolsSandbox: { kind: "shared", sandboxId: shared } }
            : { toolsSandbox: { kind: "dedicated", profileId: "linux" }, resolvedToolsSandboxProfile: PROFILE }) });
        await catalog.updateSession(id, { orchestrationId: `session-${id}`, state: "idle" });
        const { sandboxId, lifetimeId } = await catalog.requireSessionSandboxBinding(id);
        const workspace = { workspaceRef: "ws", revision: "w1", workingDirectory: { folder: "work", relativePath: "" }, folders: [{ name: "work", sourceRef: "src", checkoutRef: `chk:${id}`, readOnly: false, required: true }] };
        return { id, sandboxId, lifetimeId,
            /** A command of the agent in its turn, or one of the portal, which needs no turn. */
            run: async (role = "agent", by = dispatcher, folders = workspace) => { const callId = randomUUID(); if (role === "agent") await catalog.turnStart(id, 0, [], undefined, undefined, true);
                return await by.invoke({ sessionId: id, role, callId, turnId: role === "agent" ? "0.1" : null, sourceCallId: callId, name: "bash", arguments: { command: "true" },
                executionClass: "write", catalog: CATALOG, workspace: folders }); },
            /** What the row says, and if the program really ended. */
            end: async (state, program = "ended") => { programs.set(`session-${id}`, program); await catalog.updateSession(id, { state }); } };
    };
    const stateOf = async (sandboxId) => (await catalog.getToolsSandbox(sandboxId)).computeState;
    const act = async (method, sandboxId) => await catalog[method]({ sandboxId, ownerId: (await catalog.getToolsSandbox(sandboxId)).ownerId, isAdmin: true, expectedVersion: (await catalog.getToolsSandbox(sandboxId)).version });
    const entries = async (sandboxId) => (await query("SELECT status FROM $S.tools_sandbox_cleanup WHERE scope = 'sandbox' AND sandbox_id = $1", [sandboxId])).map(({ status }) => status);
    try {
        await body({ x, server, dispatcherOf, catalog, query, disks, pods, programs, provider, processor, session, named, stateOf, act, entries, pass: async (minutes = x.minutes + 1) => { x.minutes = minutes; return await processor().processOnce(); } });
    } finally { await catalog.close(); }
}

/** Every way to delete a sandbox. Each one gives its ID. `true`: it has no pod any more, so the entry is there before any pass. */
const WAYS_TO_DELETE = [
    ["a session that never started its sandbox is deleted", true, async ({ session, catalog }) => {
        const one = await session();
        await catalog.softDeleteSession(one.id);
        return one.sandboxId;
    }],
    ["a session with a running sandbox is deleted", false, async ({ session, catalog }) => {
        const one = await session();
        await one.run();
        await catalog.softDeleteSession(one.id);
        return one.sandboxId;
    }],
    ["a session is deleted while the release of its pod is confirmed already", true, async ({ session, catalog, query, pods }) => {
        const one = await session();
        await one.run();
        const [{ allocation_id: allocation }] = await query("SELECT allocation_id FROM $S.tools_sandboxes WHERE sandbox_id = $1", [one.sandboxId]);
        pods.delete(allocation);
        await query(`INSERT INTO $S.tools_sandbox_cleanup (scope, sandbox_id, allocation_id, provider_id, release_payload, status, completed_at)
            VALUES ('resource', $1, $2, 'with-disks', '{}', 'completed', now())`, [one.sandboxId, allocation]);
        await catalog.softDeleteSession(one.id);
        return one.sandboxId;
    }],
    ["a session is deleted that never started its sandbox and still holds a folder", true, async ({ session, catalog, query }) => {
        const one = await session();
        await catalog.reserveCheckoutWriterLeases({ checkoutRefs: [`chk:${one.id}`], sandboxId: one.sandboxId, sessionId: one.id, lifetimeId: one.lifetimeId, role: "agent", holderId: "gone", callId: "c1", leaseEpoch: 1 });
        await query("UPDATE $S.checkout_writer_leases SET updated_at = now() - interval '1 day' WHERE sandbox_id = $1", [one.sandboxId]);
        await catalog.softDeleteSession(one.id);
        return one.sandboxId;
    }],
    ["a Shared sandbox with folders is deleted", true, async ({ named, act }) => {
        const box = await named();
        await act("deleteToolsSandbox", box);
        return box;
    }],
    ["a Shared sandbox without folders is deleted", true, async ({ named, act, query }) => {
        const box = await named();
        await query("UPDATE $S.tools_sandboxes SET workspace_ref = NULL WHERE sandbox_id = $1", [box]);
        await act("deleteToolsSandbox", box);
        return box;
    }],
    ["a stopped Shared sandbox is retired", true, async ({ named, act }) => {
        const box = await named();
        await act("retireToolsSandbox", box);
        return box;
    }],
    ["a running Shared sandbox without a session is retired", false, async ({ named, act, session, catalog, pass }) => {
        const box = await named();
        const one = await session({ shared: box });
        await one.run();
        await catalog.softDeleteSession(one.id);
        await pass();
        await act("retireToolsSandbox", box);
        return box;
    }],
    ["a running Shared sandbox with a session is retired", false, async ({ named, act, session }) => {
        const box = await named();
        await (await session({ shared: box })).run();
        await act("retireToolsSandbox", box);
        return box;
    }],
];

it.each(WAYS_TO_DELETE)("the provider hears once that a sandbox is over: %s", TIMEOUT, async (_name, noPod, way) => {
    await withDisks(async (world) => {
        const { x, stateOf, entries, pass, disks, catalog } = world;
        const box = await way(world);
        expect(await entries(box)).toEqual(noPod ? ["pending"] : []);
        for (let round = 0; round < 4; round += 1) await pass();
        const { ownerId, lifetime } = await catalog.getToolsSandbox(box);
        expect([await stateOf(box), await entries(box), x.calls]).toEqual(["deleted", ["completed"], [{ sandboxId: box, ...PROFILE, ownerId, lifetime }]]);
        expect(disks.has(box)).toBe(false);
    });
});

it.each(["completed", "cancelled", "failed"])("a sandbox is over when its session is %s and its program has ended. The row and the files stay, a start is refused, and a later delete says nothing twice", TIMEOUT, async (state) => {
    await withDisks(async ({ x, session, stateOf, entries, pass, disks, catalog }) => {
        const one = await session();
        await one.run();
        await one.end(state, "works");
        await pass();
        await pass();
        // The program works, so a turn can still come, and the word of the row is not enough: the pod and its disk stay.
        expect([await stateOf(one.sandboxId), await entries(one.sandboxId), disks.has(one.sandboxId)]).toEqual(["running", [], true]);
        expect((await catalog.getSession(one.id)).toolsSandbox.isOver).toBe(undefined);
        await one.run();
        await one.end(state);
        // The search runs beside the queue: stop the pod, give it back, find the end, tell the provider.
        for (let round = 0; round < 4; round += 1) await pass();
        expect([await stateOf(one.sandboxId), await entries(one.sandboxId), x.calls.length, disks.size]).toEqual(["stopped", ["completed"], 1, 0]);
        // The portal says it to the person.
        expect((await catalog.getSession(one.id)).toolsSandbox).toMatchObject({ computeState: "stopped", isOver: true });
        await expect(one.run()).rejects.toMatchObject({ code: "SANDBOX_DETACHED", message: "The session is over, so its sandbox does not start again. Its files are still in the Workspace pane." });
        await catalog.softDeleteSession(one.id);
        await pass();
        expect([await stateOf(one.sandboxId), await entries(one.sandboxId), x.calls.length]).toEqual(["deleted", ["completed"], 1]);
    });
});

it("a stop and an idle stop say nothing, and the disk stays for the next start. A session that ends leaves a Shared sandbox alone", TIMEOUT, async () => {
    await withDisks(async ({ x, session, named, stateOf, entries, act, pass, disks }) => {
        const one = await session();
        const box = await named();
        const member = await session({ shared: box });
        await member.run();
        await member.end("completed");
        await one.run();
        await act("requestToolsSandboxComputeStop", one.sandboxId);
        await pass();
        await one.run();
        await one.end("idle", "works");
        await pass(x.minutes + 30);
        await pass();
        expect([await stateOf(one.sandboxId), await stateOf(box), await entries(one.sandboxId), await entries(box), x.calls]).toEqual(["stopped", "stopped", [], [], []]);
        expect([...disks].sort()).toEqual([one.sandboxId, box].sort());
    });
});

/** A Workflow whose row and program say only that the live run has ended. `run` admits one, and `end` ends it. */
async function workflowOf({ session, query, x }, { serviceKind = null, ...options } = {}) {
    const one = await session(options);
    await query("UPDATE $S.sessions SET session_kind = 'workflow', service_kind = $2 WHERE session_id = $1", [one.id, serviceKind]);
    await query(`INSERT INTO $S.workflow_definitions (workflow_session_id, parent_session_id, api_version, semver, state, current_revision, notify_parent)
        VALUES ($1, $1, 'pilotswarm.dev/v1', '1.0.0', 'draft', 1, TRUE)`, [one.id]);
    await query(`INSERT INTO $S.workflow_revisions (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
        VALUES ($1, 1, 'x', 'y', TRUE, '[]', 'w', '1.0.0', '{}', 'ir', '{"kind":"system"}')`, [one.id]);
    x.status = async () => { throw new Error("The runs decide, not the program."); };
    await one.end("completed");
    return { ...one,
        admit: async (mode, status = "running") => {
            const id = randomUUID();
            await query(`INSERT INTO $S.workflow_runs (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs, controller_instance_id, start_operation_id, status, test_agent_mode, paused_from)
                VALUES ($1, $2, $3, 1, 'y', 'ir', '{}', $1, $1, $4, CASE WHEN $3 = 'test' THEN 'mocked' END, CASE WHEN $4 = 'paused' THEN 'running' END)`, [id, one.id, mode, status]);
            return id;
        },
        finish: async (id, status = "completed") => { await query("UPDATE $S.workflow_runs SET status = $2, paused_from = NULL, finished_at = now() WHERE run_id = $1", [id, status]); } };
}

it("a test that goes on after the live run has ended keeps its pod and its disk", TIMEOUT, async () => {
    await withDisks(async (world) => {
        const { x, stateOf, entries, pass, disks } = world;
        const one = await workflowOf(world);
        const [test, live] = [await one.admit("test"), await one.admit("live")];
        await one.run();
        await one.finish(live);
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await stateOf(one.sandboxId), await entries(one.sandboxId)]).toEqual(["running", []]);
        await one.run();
        await one.finish(test);
        for (let round = 0; round < 4; round += 1) await pass();
        expect([await stateOf(one.sandboxId), await entries(one.sandboxId), disks.size, x.calls.length]).toEqual(["stopped", ["completed"], 0, 1]);
    });
});

it("a test that goes on after the live run has ended keeps its commands in a Shared sandbox", TIMEOUT, async () => {
    await withDisks(async (world) => {
        const { x, server, catalog, named, query, pass } = world;
        x.look = server;
        const one = await workflowOf(world, { shared: await named() });
        const [test, live] = [await one.admit("test"), await one.admit("live")];
        await one.run();
        await query("UPDATE $S.managed_tool_calls SET job_tree_state = 'running'");
        await one.finish(live);
        const claim = async () => (await catalog.claimObservableRunningManagedJobCalls({ providerIds: [PROFILE.providerId], observeIntervalSeconds: 0.05, now: new Date(Date.now() + 60_000) })).map(({ cancelRequested }) => cancelRequested);
        expect(await claim()).toEqual([false]);
        await one.finish(test);
        await query("UPDATE $S.managed_tool_calls SET job_observed_at = NULL");
        await pass();
        expect(await query("SELECT cancel_requested_at IS NOT NULL AS ordered, job_tree_state AS tree FROM $S.managed_tool_calls")).toEqual([{ ordered: true, tree: "exited" }]);
    });
});

it("a Workflow with only tests can still get its live run. One whose live run was cancelled before it began is over, without a program", TIMEOUT, async () => {
    await withDisks(async (world) => {
        const { entries, pass, disks, act } = world;
        const one = await workflowOf(world);
        const test = await one.admit("test");
        await one.run();
        await one.finish(test);
        await act("requestToolsSandboxComputeStop", one.sandboxId);
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await entries(one.sandboxId), disks.size]).toEqual([[], 1]);
        await one.finish(await one.admit("live", "admitted"), "cancelled");
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await entries(one.sandboxId), disks.size]).toEqual([["completed"], 0]);
    });
});

it.each([["running", true], ["stopped", false]])("the disk of a deleted Shared sandbox goes also when its folders cannot be released: %s", TIMEOUT, async (_name, isRunning) => {
    await withDisks(async ({ x, session, named, stateOf, entries, act, pass, disks, catalog }) => {
        x.folders = async () => { throw new Error("The folder has no record."); };
        const box = await named();
        const one = await session({ shared: box });
        await one.run();
        if (!isRunning) { await act("requestToolsSandboxComputeStop", box); await pass(); }
        await catalog.softDeleteSession(one.id);
        await pass();
        x.podStays = isRunning;
        await act("deleteToolsSandbox", box);
        await pass();
        expect(await entries(box)).toEqual(isRunning ? [] : ["completed"]);
        x.podStays = false;
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await stateOf(box), await entries(box), disks.size, x.calls.filter((call) => call.sandboxId).length]).toEqual(["deleting", ["completed"], 0, 1]);
    });
});

it("a queue that uses the whole time of the pass takes nothing from the search for ended sessions", TIMEOUT, async () => {
    await withDisks(async ({ x, session, entries, act, pass, processor }) => {
        const [ended, stuck] = [await session(), await session()];
        for (const one of [ended, stuck]) await one.run();
        await act("requestToolsSandboxComputeStop", ended.sandboxId);
        await pass();
        await ended.end("completed");
        x.podStays = "hangs";
        await act("requestToolsSandboxComputeStop", stuck.sandboxId);
        const cut = new AbortController();
        const passed = processor().processOnce({ signal: cut.signal });
        await expect.poll(() => entries(ended.sandboxId), { timeout: 10_000 }).toHaveLength(1);
        cut.abort();
        await passed;
    });
});

it("a late message hides the end of a session whose program is gone: after 10 minutes the row counts no more", TIMEOUT, async () => {
    await withDisks(async ({ x, session, entries, act, pass, query, disks }) => {
        const [ended, works, fresh, waits] = [await session(), await session(), await session(), await session()];
        for (const one of [ended, works, fresh]) { await one.run(); await act("requestToolsSandboxComputeStop", one.sandboxId); }
        await pass();
        await ended.end("running", "missing");
        await works.end("running", "works");
        await fresh.end("running", "missing");
        // No Worker took its first message yet, so there is no program either.
        await waits.end("running", "missing");
        const older = async (minutes) => await query("UPDATE $S.sessions SET updated_at = now() - make_interval(mins => $1) WHERE session_id <> $2", [minutes, fresh.id]);
        const passes = async () => { for (let round = 0; round < 3; round += 1) await pass(); };
        await older(9);
        await passes();
        expect(x.calls).toEqual([]);
        await older(11);
        await passes();
        expect(await Promise.all([ended, works, fresh, waits].map(({ sandboxId }) => entries(sandboxId)))).toEqual([["completed"], [], [], []]);
        expect([...disks].sort()).toEqual([works.sandboxId, fresh.sandboxId].sort());
        await expect(ended.run()).rejects.toMatchObject({ code: "SANDBOX_DETACHED", message: expect.stringContaining("The session is over") });
    });
});

it("such a hidden end also stops a pod that still runs a command", TIMEOUT, async () => {
    await withDisks(async ({ x, server, session, stateOf, entries, pass, query, disks }) => {
        const [ended, works] = [await session(), await session()];
        for (const one of [ended, works]) await one.run();
        // Each has a web server in the background, so the idle stop leaves both pods alone.
        await query("UPDATE $S.managed_tool_calls SET job_tree_state = 'running'");
        x.look = server;
        await ended.end("running", "missing");
        await works.end("running", "works");
        const states = async () => await Promise.all([ended, works].map(({ sandboxId }) => stateOf(sandboxId)));
        const passes = async (minutes) => {
            await query("UPDATE $S.sessions SET updated_at = now() - make_interval(mins => $1)", [minutes]);
            for (let round = 0; round < 4; round += 1) await pass();
        };
        await passes(9);
        expect(await states()).toEqual(["running", "running"]);
        await passes(11);
        expect([await states(), await entries(ended.sandboxId), await entries(works.sandboxId), [...disks]]).toEqual([["stopped", "running"], ["completed"], [], [works.sandboxId]]);
    });
});

it("the sandbox that a person started before the first message stays, however long no Worker takes that message", TIMEOUT, async () => {
    await withDisks(async ({ x, session, stateOf, entries, act, pass, query, disks }) => {
        const [running, stopped] = [await session(), await session()];
        for (const one of [running, stopped]) await one.run("control");
        await act("requestToolsSandboxComputeStop", stopped.sandboxId);
        await pass();
        // The first message is in the queue, so the row says "running", and there is no program yet.
        for (const one of [running, stopped]) await one.end("running", "missing");
        await query("UPDATE $S.sessions SET updated_at = now() - interval '11 minutes'");
        for (let round = 0; round < 4; round += 1) await pass();
        expect(await Promise.all([running, stopped].map(async ({ sandboxId }) => [await stateOf(sandboxId), await entries(sandboxId), disks.has(sandboxId)])))
            .toEqual([["running", [], true], ["stopped", [], true]]);
        for (const one of [running, stopped]) await one.run();
    });
});

it("a session that ends before its first message has no program: its row alone ends its sandbox", TIMEOUT, async () => {
    await withDisks(async ({ session, catalog, query, disks, pods, pass, stateOf, entries }) => {
        const one = await session();
        await one.run("control");
        await query("UPDATE $S.sessions SET orchestration_id = NULL WHERE session_id = $1", [one.id]);
        await pass();
        expect(await stateOf(one.sandboxId)).toBe("running");
        await catalog.updateSession(one.id, { state: "completed" });
        await pass();
        await pass();
        await pass();
        expect([await stateOf(one.sandboxId), pods.size, disks.size, await entries(one.sandboxId)]).toEqual(["stopped", 0, 0, ["completed"]]);
    });
});

it("the portal starts no sandbox for a session that is over, also when its sandbox never ran", TIMEOUT, async () => {
    await withDisks(async ({ session, pods }) => {
        const [over, open] = [await session(), await session()];
        await over.end("completed");
        await expect(over.run("control")).rejects.toMatchObject({ code: "SANDBOX_DETACHED", message: expect.stringContaining("The session is over") });
        expect(pods.size).toBe(0);
        await open.run("control");
        expect(pods.size).toBe(1);
    });
});

it("a member that leaves without a proof holds back neither the idle stop nor the stop of a start without an end", TIMEOUT, async () => {
    await withDisks(async ({ x, session, named, stateOf, pass, catalog, query }) => {
        const [idle, starting] = [await named("idle"), await named("starting")];
        for (const box of [idle, starting]) {
            const one = await session({ shared: box });
            await one.run();
            await catalog.softDeleteSession(one.id);
        }
        await query("UPDATE $S.managed_tool_calls SET job_tree_state = 'running'");
        await query("UPDATE $S.tools_sandboxes SET compute_state = 'starting', last_activity_at = now() - interval '2 hours' WHERE sandbox_id = $1", [starting]);
        x.memberStays = true;
        for (const minutes of [11, 12, 13]) await pass(minutes);
        expect([await stateOf(idle), await stateOf(starting)]).toEqual(["stopped", "stopped"]);
        expect(await query("SELECT DISTINCT membership_state FROM $S.session_sandbox_bindings")).toEqual([{ membership_state: "revoked" }]);
    });
});

it("the portal starts no sandbox for a session that is over, also when its start never got a pod", TIMEOUT, async () => {
    await withDisks(async ({ session, pods, query }) => {
        const one = await session();
        await query("UPDATE $S.tools_sandboxes SET compute_state = 'starting', allocation_id = 'no-pod' WHERE sandbox_id = $1", [one.sandboxId]);
        await one.end("completed");
        await expect(one.run("control")).rejects.toMatchObject({ code: "SANDBOX_DETACHED", message: expect.stringContaining("The session is over") });
        expect(pods.size).toBe(0);
    });
});

it("the clean-up leaves the pod and the commands of a turn that runs alone, also when the row still says completed", TIMEOUT, async () => {
    await withDisks(async ({ x, server, session, named, stateOf, pass, catalog, query }) => {
        x.look = server;
        const [own, member] = [await session(), await session({ shared: await named() })];
        for (const one of [own, member]) {
            await one.end("completed", "works");
            // The start of the turn is written, and "running" was refused by the database.
            await one.run();
        }
        await query("UPDATE $S.managed_tool_calls SET job_tree_state = 'running'");
        const ordered = async () => (await query("SELECT count(cancel_requested_at)::int AS n FROM $S.managed_tool_calls"))[0].n;
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await stateOf(own.sandboxId), await stateOf(member.sandboxId), await ordered()]).toEqual(["running", "running", 0]);
        // Between two turns, everything waits for the next one: the pod, and a server in a Shared sandbox.
        for (const one of [own, member]) await catalog.updateSession(one.id, { state: "completed" });
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await stateOf(own.sandboxId), await stateOf(member.sandboxId), await ordered()]).toEqual(["running", "running", 0]);
        x.status = async () => "completed";
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await stateOf(own.sandboxId), await stateOf(member.sandboxId), await ordered()]).toEqual(["stopped", "running", 2]);
    });
});

it.each([["a draft of a Workflow that had only tests", null], ["a session that an agent made to test its Workflow", "workflow-test"]])("%s is over with the session that made it: its pod and its disk go, and only a test that needs no sandbox can start", TIMEOUT, async (_name, serviceKind) => {
    await withDisks(async (world) => {
        const { x, session, stateOf, entries, pass, disks, query, catalog } = world;
        const maker = await session();
        const one = await workflowOf(world, { serviceKind });
        await query("UPDATE $S.sessions SET parent_session_id = $2 WHERE session_id = $1", [one.id, maker.id]);
        await one.finish(await one.admit("test"));
        await one.run("control");
        const passes = async () => { x.minutes = 0; for (let round = 0; round < 4; round += 1) await pass(); return [await stateOf(one.sandboxId), await entries(one.sandboxId), disks.has(one.sandboxId)]; };
        expect(await passes(), "its maker is there, so a run can still come").toEqual(["running", [], true]);
        await one.finish(await one.admit("test"));
        await one.run("control");
        let program = null;
        x.status = async (id) => { expect(id).toBe(`session-${maker.id}`); return program; };
        await maker.end("completed");
        expect(await passes(), "a schedule can wake its maker").toEqual(["running", [], true]);
        const paused = await one.admit("test", "paused");
        program = "completed";
        expect(await passes(), "a paused test goes on").toEqual(["running", [], true]);
        await one.finish(paused);
        expect(await passes()).toEqual(["stopped", ["completed"], false]);
        const start = async (runsScripts) => { const runId = randomUUID(); return await catalog.workflowStore().startTest({ workflowSessionId: one.id, expectedRevision: 1, definitionHash: "y", operationId: runId, requestSha256: runId, runsScripts,
            start: { runId, mode: "test", controllerInstanceId: `wft-${runId}`, inputsText: "{}", kvText: "{}", testAgentMode: "mocked" } }); };
        await expect(start(true)).rejects.toMatchObject({ code: "SESSION_NOT_LIVE", message: expect.stringMatching(/its sandbox does not start again. Nothing was tested/) });
        expect(await start(false)).toMatchObject({ replayed: false });
    });
});

it.each(["idle", "waiting", "error", "input_required", "running"])("a program that has ended ends its session, also when the row says %s: the pod stops, and the sandbox is over", TIMEOUT, async (state) => {
    await withDisks(async ({ x, server, session, named, stateOf, entries, pass, query, disks, catalog }) => {
        const box = await named();
        const [ended, starts, works, missing, member] = [await session(), await session(), await session(), await session(), await session({ shared: box })];
        const all = [ended, starts, works, missing, member];
        for (const one of all) await one.run();
        // Each has a server in the background, so no idle stop comes.
        await query("UPDATE $S.managed_tool_calls SET job_tree_state = 'running'");
        // This pod still starts, so it has no command.
        await query("UPDATE $S.tools_sandboxes SET compute_state = 'starting' WHERE sandbox_id = $1", [starts.sandboxId]);
        await query("UPDATE $S.managed_tool_calls SET job_tree_state = 'exited' WHERE sandbox_id = $1", [starts.sandboxId]);
        x.look = server;
        for (const one of [ended, starts, member]) await one.end(state);
        await works.end(state, "works");
        await missing.end(state, "missing");
        for (let round = 0; round < 5; round += 1) await pass();
        expect(await Promise.all([ended, starts, works, missing].map(async ({ sandboxId }) => [await stateOf(sandboxId), await entries(sandboxId), disks.has(sandboxId)])))
            .toEqual([["stopped", ["completed"], false], ["stopped", ["completed"], false], ["running", [], true], ["running", [], true]]);
        // In a Shared sandbox only its own commands end.
        expect([(await query("SELECT session_id FROM $S.managed_tool_calls WHERE cancel_requested_at IS NOT NULL")).map(({ session_id }) => session_id).sort(), await entries(box)]).toEqual([[ended.id, member.id].sort(), []]);
        expect(await Promise.all(all.map(async ({ id }) => (await catalog.getSession(id)).state))).toEqual(["failed", "failed", state, state, "failed"]);
    });
});

it("the pod of an ended session waits for its open commands, also after the first batch and a look that failed, but 10 minutes at most", TIMEOUT, async () => {
    await withDisks(async ({ x, session, processor, stateOf, query, catalog }) => {
        const [one, silent] = [await session(), await session()];
        for (const callId of ["a", "b", "c"]) await one.run();
        await silent.run();
        await query("UPDATE $S.managed_tool_calls SET status = 'pending', outcome = NULL, exit_code = NULL, job_tree_state = 'running'");
        let failed = false;
        x.look = (ref) => {
            if (ref.member.sessionId === silent.id) throw new Error("No answer.");
            if (!failed) { failed = true; throw new Error("No answer this time."); }
            return { status: "completed", outcome: { callId: ref.callId, ref, result: "built", exitCode: 0, jobTreeState: "exited" } };
        };
        for (const { end } of [one, silent]) await end("completed");
        const worker = processor();
        const states = async () => await Promise.all([one, silent].map(({ sandboxId }) => stateOf(sandboxId)));
        await worker.processOnce({ limit: 2 });
        expect(await states()).toEqual(["running", "running"]);
        for (let round = 0; round < 6; round += 1) { x.minutes += 1; await worker.processOnce({ limit: 2 }); }
        expect(await states()).toEqual(["stopped", "running"]);
        expect(await query("SELECT DISTINCT status, exit_code FROM $S.managed_tool_calls WHERE session_id = $1", [one.id])).toEqual([{ status: "completed", exit_code: 0 }]);
        x.minutes += 11;
        await worker.processOnce();
        expect(await states()).toEqual(["stopped", "stopped"]);
    });
});

it("the portal starts the stopped sandbox of a session that says completed while its program goes on", TIMEOUT, async () => {
    await withDisks(async ({ session, act, pass, stateOf, catalog, dispatcherOf }) => {
        const one = await session();
        await one.run();
        await act("requestToolsSandboxComputeStop", one.sandboxId);
        await pass();
        await one.end("completed", "works");
        const asked = [];
        for (const answer of ["completed", "missing"]) await expect(one.run("control", dispatcherOf(async (id) => { asked.push(id); return answer; }))).rejects.toMatchObject({ code: "SANDBOX_DETACHED" });
        expect([await stateOf(one.sandboxId), asked]).toEqual(["stopped", [`session-${one.id}`, `session-${one.id}`]]);
        await one.run("control", dispatcherOf(async () => null));
        expect([await stateOf(one.sandboxId), (await catalog.getSession(one.id)).state]).toEqual(["running", "completed"]);
    });
});

it("a late running in the row hides no end: both rows say it, and a member of a Shared sandbox loses only its commands", TIMEOUT, async () => {
    await withDisks(async ({ x, server, session, named, stateOf, pass, catalog, query }) => {
        const [own, member] = [await session(), await session({ shared: await named() })];
        for (const one of [own, member]) { await one.run(); await one.end("running"); }
        await query("UPDATE $S.managed_tool_calls SET job_tree_state = 'running'");
        await query("UPDATE $S.sessions SET updated_at = now() - interval '11 minutes'");
        x.look = server;
        for (let round = 0; round < 3; round += 1) await pass();
        expect(await Promise.all([own, member].map(async ({ id, sandboxId }) => [(await catalog.getSession(id)).state, await stateOf(sandboxId)]))).toEqual([["failed", "stopped"], ["failed", "running"]]);
        expect(await query("SELECT session_id FROM $S.managed_tool_calls WHERE cancel_requested_at IS NOT NULL")).toContainEqual({ session_id: member.id });
    });
});

it.each(["dedicated", "shared"])("an old answer about a program says nothing about a session that was deleted and came back since: %s", TIMEOUT, async (kind) => {
    await withDisks(async ({ x, session, named, query, catalog, stateOf, pass }) => {
        const shared = kind === "shared" ? await named() : undefined;
        const old = await session({ shared });
        await old.run();
        let again;
        x.status = async () => {
            if (again) return null;
            await catalog.softDeleteSession(old.id);
            again = await session({ id: old.id, shared });
            await again.run();
            await query("UPDATE $S.managed_tool_calls SET job_tree_state = 'running' WHERE lifetime_id = $1", [again.lifetimeId]);
            return "failed";
        };
        await pass();
        expect([(await catalog.getSession(old.id)).state, await stateOf(again.sandboxId)]).toEqual(["idle", "running"]);
        expect(await query("SELECT cancel_requested_at FROM $S.managed_tool_calls WHERE lifetime_id = $1", [again.lifetimeId])).toEqual([{ cancel_requested_at: null }]);
        await expect(catalog.turnStart(old.id, 0, [], undefined, undefined, true)).resolves.toBeDefined();
    });
});

it.each([["runs", false], ["is stopped", true]])("a draft that gets its live run while the pass asks for its maker keeps its sandbox: the pod %s", TIMEOUT, async (_name, stopped) => {
    await withDisks(async (world) => {
        const { x, session, stateOf, entries, act, pass, query } = world;
        const maker = await session();
        const one = await workflowOf(world);
        await query("UPDATE $S.sessions SET parent_session_id = $2 WHERE session_id = $1", [one.id, maker.id]);
        await one.run("control");
        x.status = async () => null;
        if (stopped) await act("requestToolsSandboxComputeStop", one.sandboxId);
        await pass();
        await maker.end("completed");
        let asked = 0;
        x.status = async (id) => {
            if (id !== `session-${maker.id}`) return null;
            if ((asked += 1) === 1) await one.admit("live");
            return "completed";
        };
        for (let round = 0; round < 3; round += 1) await pass();
        expect([asked, await stateOf(one.sandboxId), await entries(one.sandboxId)]).toEqual([1, stopped ? "stopped" : "running", []]);
    });
});

it("the search for hidden ends comes to each session, however many are idle", TIMEOUT, async () => {
    await withDisks(async ({ session, processor, catalog }) => {
        const all = [];
        for (let i = 0; i < 5; i += 1) { const one = await session(); await one.run(); await one.end("idle", "works"); all.push(one); }
        const last = all.sort((a, b) => (a.id < b.id ? -1 : 1))[4];
        await last.end("idle");
        const worker = processor();
        for (let round = 0; round < 3; round += 1) await worker.processOnce({ limit: 2 });
        expect(await Promise.all(all.map(async ({ id }) => (await catalog.getSession(id)).state))).toEqual(["idle", "idle", "idle", "idle", "failed"]);
    });
});

it("a Workflow that lost its controller is over, although its run is active", TIMEOUT, async () => {
    await withDisks(async (world) => {
        const { x, stateOf, entries, pass, disks, programs } = world;
        const one = await workflowOf(world);
        await one.admit("live");
        x.status = async (id) => programs.get(id) === "ended" ? "failed" : null;
        await one.end("running", "works");
        await one.run("control");
        const passes = async () => {
            for (let round = 0; round < 5; round += 1) await pass();
            return [await stateOf(one.sandboxId), await entries(one.sandboxId), disks.has(one.sandboxId)];
        };
        expect(await passes()).toEqual(["running", [], true]);
        programs.set(`session-${one.id}`, "ended");
        expect(await passes()).toEqual(["stopped", ["completed"], false]);
    });
});

it("programs that do not say how they are take nothing from the queue, and their late answer ends nothing", TIMEOUT, async () => {
    await withDisks(async ({ x, session, stateOf, entries, act, pass, catalog, query }) => {
        const slow = await Promise.all([1, 2, 3].map(() => session()));
        for (const one of slow) { await one.run(); await act("requestToolsSandboxComputeStop", one.sandboxId); }
        await pass();
        const [fast, due] = [slow[0], await session()];
        await due.run();
        for (const one of slow) await one.end("completed");
        await catalog.softDeleteSession(due.id);
        const late = [];
        x.searchMs = 3_000;
        x.status = async (id) => id === `session-${fast.id}` ? "failed" : await new Promise((answer) => { late.push(() => answer("failed")); });
        const began = Date.now();
        expect((await pass()).completed).toBeGreaterThan(0);
        expect(Date.now() - began).toBeLessThan(20_000);
        expect([late.length, await stateOf(due.sandboxId), await entries(fast.sandboxId)]).toEqual([2, "deleted", [expect.stringMatching(/^(pending|completed)$/)]]);
        for (const answer of late) answer();
        await query("SELECT pg_sleep(0.2)");
        expect((await query("SELECT count(*)::int AS over FROM $S.tools_sandboxes WHERE over_at IS NOT NULL"))[0].over).toBe(1);
    });
});

it("the pod goes first, and the provider hears of the end only after its release is confirmed", TIMEOUT, async () => {
    await withDisks(async ({ x, session, catalog, entries, pass, disks }) => {
        const one = await session();
        await one.run();
        await catalog.softDeleteSession(one.id);
        x.podStays = true;
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await entries(one.sandboxId), x.calls, disks.size]).toEqual([[], [], 1]);
        x.podStays = false;
        await pass();
        await pass();
        expect([await entries(one.sandboxId), x.calls.length, disks.size]).toEqual([["completed"], 1, 0]);
    });
});

it("a provider that fails five times is asked again, and the status counts the late release. The person sees the sandbox as deleted all the time", TIMEOUT, async () => {
    await withDisks(async ({ x, session, catalog, stateOf, entries, pass, disks }) => {
        const one = await session();
        await one.run();
        await catalog.softDeleteSession(one.id);
        let failures = 5;
        x.disk = async () => { if (failures-- > 0) throw unconfirmed(); };
        for (let round = 0; round < 6; round += 1) await pass(x.minutes + 2);
        expect([await stateOf(one.sandboxId), await entries(one.sandboxId), x.calls.length]).toEqual(["deleted", ["pending"], 5]);
        expect(await catalog.readToolsSandboxCleanupHealth({ now: new Date(Date.now() + x.minutes * 60_000) })).toMatchObject({ openOver5m: 1 });
        await pass(x.minutes + 5);
        expect([await entries(one.sandboxId), x.calls.length, disks.size]).toEqual([["completed"], 6, 0]);
    });
});

it("a Worker that dies between two steps loses nothing: the next one goes on from the database", TIMEOUT, async () => {
    await withDisks(async ({ x, session, catalog, processor, entries, pass, disks }) => {
        const one = await session();
        await one.run();
        await one.end("completed");
        await pass();
        const last = await session();
        // The first Worker ends the sandbox and dies before it asks the provider.
        const claim = catalog.claimToolsSandboxCleanupBatch;
        catalog.claimToolsSandboxCleanupBatch = async () => { throw new Error("The Worker died."); };
        await expect(processor().processOnce()).rejects.toThrow("The Worker died.");
        catalog.claimToolsSandboxCleanupBatch = claim;
        // The second one asks the provider and dies before it writes that down.
        const complete = catalog.completeToolsSandboxCleanupItem;
        catalog.completeToolsSandboxCleanupItem = async () => await new Promise(() => {});
        const dying = processor();
        void dying.processOnce().catch(() => {});
        await expect.poll(() => x.calls.length, TIMEOUT).toBe(1);
        expect([await entries(one.sandboxId), disks.size]).toEqual([["in_progress"], 0]);
        catalog.completeToolsSandboxCleanupItem = complete;
        await pass(x.minutes + 5);
        expect([await entries(one.sandboxId), x.calls.map(({ sandboxId }) => sandboxId), await entries(last.sandboxId)]).toEqual([["completed"], [one.sandboxId, one.sandboxId], []]);
    });
});

it("a session that comes back after its delete has a sandbox of its own, and the late call for the old one leaves it alone", TIMEOUT, async () => {
    await withDisks(async ({ x, session, catalog, entries, pass, disks }) => {
        const old = await session();
        await old.run();
        await catalog.softDeleteSession(old.id);
        x.disk = async () => { throw unconfirmed(); };
        await pass();
        await pass();
        const again = await session({ id: old.id });
        await again.run();
        x.disk = async () => {};
        await pass(x.minutes + 5);
        expect(again.sandboxId).not.toBe(old.sandboxId);
        expect([new Set(x.calls.map(({ sandboxId }) => sandboxId)), await entries(old.sandboxId), await entries(again.sandboxId), [...disks]]).toEqual([new Set([old.sandboxId]), ["completed"], [], [again.sandboxId]]);
    });
});

it("only a pass sends it: the direct release of one sandbox, which a restart uses, leaves the entry alone", TIMEOUT, async () => {
    await withDisks(async ({ x, session, catalog, processor, entries, pass }) => {
        const one = await session();
        await catalog.softDeleteSession(one.id);
        await processor().processOnce({ sandboxId: one.sandboxId, limit: 1 });
        expect([await entries(one.sandboxId), x.calls]).toEqual([["pending"], []]);
        await pass();
        expect(await entries(one.sandboxId)).toEqual(["completed"]);
    });
});

it("two Workers with the same provider that want to sweep in the same minute: one does, and the clock of the database decides", TIMEOUT, async () => {
    await withDisks(async ({ x, catalog, processor, query }) => {
        let sweeps = 0;
        x.sweep = async () => { sweeps += 1; };
        const both = async () => { await Promise.all([processor(), processor()].map((worker) => worker.processOnce({ withSweep: true }))); return sweeps; };
        // Nothing to claim: the first pass of a deployment writes this row.
        expect(await both()).toBe(0);
        await query("INSERT INTO $S.system_workflow_control (ref, min_version, min_version_sha256) VALUES ('pilotswarm/tools-sandbox-cleanup', '1.0.0', 'sha')");
        x.minutes = 90; // The clock of a Worker does not count.
        expect([await both(), await both()]).toEqual([1, 1]);
        await query(AN_OLD_SWEEP);
        expect(await both()).toBe(2);
        await processor().processOnce();
        expect([sweeps, (await catalog.readSystemWorkflowControl("pilotswarm/tools-sandbox-cleanup")).lastSweep]).toEqual([2, { at: expect.any(Date), failed: 0 }]);
        // Each other statement returns it too.
        const [ref, schema] = ["pilotswarm/tools-sandbox-cleanup", getEnv().cmsSchema];
        const { lastSweep } = await catalog.readSystemWorkflowControl(ref);
        const rows = await catalog.withTransaction(async (client) => [
            (await createSystemWorkflowControl(client, schema, { ref, minVersion: "1.0.0", minVersionSha256: "sha" })).row,
            await lockSystemWorkflowControl(client, schema, ref),
        ]);
        rows.push(await catalog.bumpSystemWorkflowPassCounters({ ref, passDelta: 1, providerlessDelta: 0 }));
        expect(rows.map((row) => row.lastSweep)).toEqual([lastSweep, lastSweep, lastSweep]);
    });
});

it("a sweep runs beside the queue. One that fails or hangs is counted, and takes nothing from the queue", TIMEOUT, async () => {
    await withDisks(async ({ x, session, catalog, processor, entries, query }) => {
        await query("INSERT INTO $S.system_workflow_control (ref, min_version, min_version_sha256) VALUES ('pilotswarm/tools-sandbox-cleanup', '1.0.0', 'sha')");
        const sweep = async () => {
            await query(AN_OLD_SWEEP);
            const batch = await processor().processOnce({ withSweep: true });
            return [batch.completed, batch.failed, (await catalog.readSystemWorkflowControl("pilotswarm/tools-sandbox-cleanup")).lastSweep?.failed];
        };
        const one = await session();
        await catalog.softDeleteSession(one.id);
        // It ends only when the queue is done, and the queue does not wait for it.
        x.sweep = async () => { while ((await entries(one.sandboxId))[0] !== "completed") await query("SELECT pg_sleep(0.01)"); };
        expect(await sweep()).toEqual([1, 0, 0]);
        x.calls.length = 0;
        x.sweep = async () => { throw new Error("The cluster does not answer."); };
        expect(await sweep()).toEqual([0, 0, 1]);
        let stopped;
        x.sweepMs = 300;
        x.sweep = async ({ signal }) => await new Promise(() => { signal.addEventListener("abort", () => { stopped = true; }); });
        expect(await sweep()).toEqual([0, 0, 1]);
        expect([stopped, x.calls]).toEqual([true, ["The cluster does not answer.", 'The sweep of provider "with-disks" timed out.']]);
        // Without a claim, only the sweep is left out.
        const two = await session();
        await catalog.softDeleteSession(two.id);
        catalog.claimToolsSandboxSweep = async () => { throw new Error("The claim failed."); };
        expect((await sweep()).slice(0, 2)).toEqual([1, 0]);
        expect(x.calls).toContain("The claim failed.");
    });
});

it("Workers with different providers: each provider is swept in its own minute, and an old result changes nothing", TIMEOUT, async () => {
    await withDisks(async ({ catalog, query }) => {
        await query("INSERT INTO $S.system_workflow_control (ref, min_version, min_version_sha256) VALUES ('pilotswarm/tools-sandbox-cleanup', '1.0.0', 'sha')");
        const swept = [];
        const sweeps = { a: async () => {}, b: async () => {} };
        const pass = async (...ids) => {
            const providers = new Map(ids.map((id) => [id, { id, sweep: async () => { swept.push(id); await sweeps[id](); } }]));
            await new ToolsSandboxCleanupProcessor({ catalog, getProvider: (id) => providers.get(id), listLocalProviderIds: () => ids, onError: () => {} }).processOnce({ withSweep: true });
            return swept.splice(0).sort().join();
        };
        const failed = async () => (await catalog.readSystemWorkflowControl("pilotswarm/tools-sandbox-cleanup")).lastSweep.failed;

        // The Worker with "a" comes first, again and again. It takes nothing from "b".
        expect([await pass("a"), await pass("a"), await pass("b"), await pass("a", "b")]).toEqual(["a", "", "b", ""]);
        await query(AN_OLD_SWEEP);
        expect([await pass("a"), await pass("a", "b"), await failed()]).toEqual(["a", "b", 0]);

        // The number of failures is the sum of the last sweeps, whoever did them.
        sweeps.b = async () => { throw new Error("The cluster does not answer."); };
        await query(AN_OLD_SWEEP);
        expect([await pass("b"), await failed(), await pass("a"), await failed()]).toEqual(["b", 1, "a", 1]);

        // The sweep of a Worker that hung ends after the next one: its result is old.
        await query(AN_OLD_SWEEP);
        const [old] = await catalog.claimToolsSandboxSweep(["b"]);
        expect(await failed(), "the last result counts while the next sweep runs").toBe(1);
        await query(AN_OLD_SWEEP);
        sweeps.b = async () => {};
        expect([await pass("b"), await failed()]).toEqual(["b", 0]);
        await catalog.recordToolsSandboxSweep({ ...old, failed: true });
        expect(await failed()).toBe(0);

        // A provider that was removed does not count for ever.
        const [last] = await (await query(AN_OLD_SWEEP), catalog.claimToolsSandboxSweep(["gone"]));
        await catalog.recordToolsSandboxSweep({ ...last, failed: true });
        expect(await failed()).toBe(1);
        await query("UPDATE $S.extension_storage SET expires_at = now() WHERE key = 'gone'");
        expect(await failed(), "also when no sweep comes after it").toBe(0);
        await query(AN_OLD_SWEEP);
        await catalog.claimToolsSandboxSweep(["gone"]);
        expect(await failed(), "it came back, and its new sweep has no result yet").toBe(0);
    });
});

it("a Worker without the provider of a sandbox, or without the root of its folder, leaves all of its work to the others", TIMEOUT, async () => {
    await withDisks(async ({ x, catalog, session, named, act, stateOf, pods, provider, query }) => {
        const [idle, ended, deleted, box] = [await session(), await session(), await session(), await named("box", { root: "a", folder: "app" })];
        // Only default folders: no root in its choice, but the provider said who keeps them.
        const plain = await named("plain", null, "a");
        for (const one of [idle, ended, deleted]) await one.run();
        await ended.end("completed");
        await catalog.softDeleteSession(deleted.id);
        await act("deleteToolsSandbox", box);
        await act("deleteToolsSandbox", plain);
        const released = [];
        x.minutes = 90;
        const worker = (own, roots) => new ToolsSandboxCleanupProcessor({ catalog, getProvider: (id) => (id === own.id ? own : null), listLocalProviderIds: () => [own.id], onError: (error) => x.calls.push(error.message),
            getWorkspaceProvider: () => ({ listRoots: async () => roots.map((name) => ({ name, path: `/${name}` })), releaseSandbox: async ({ sandboxId, root }) => { released.push(`${sandboxId} ${roots} ${root}`); return { ok: true }; } }),
            endOfProgram: async () => (own === provider ? "failed" : null), now: () => new Date(Date.now() + x.minutes * 60_000) });
        const rows = async () => await query("SELECT status, attempts FROM $S.tools_sandbox_cleanup ORDER BY cleanup_id");
        const before = await rows();
        const other = worker({ ...provider, id: "other", stop: async () => { throw new Error("Not mine."); } }, ["b"]);
        for (let i = 0; i < 3; i += 1) await other.processOnce({ withSweep: true });
        expect([await rows(), pods.size, released, x.calls]).toEqual([before, 3, [], []]);
        expect([await stateOf(idle.sandboxId), await stateOf(ended.sandboxId)]).toEqual(["running", "running"]);

        // The right provider, but not the root of the folder.
        await worker(provider, ["b"]).processOnce({ withSweep: true });
        expect(released.filter((one) => one.startsWith(box) || one.startsWith(plain))).toEqual([]);
        for (let i = 0; i < 3; i += 1) { x.minutes += 90; await worker(provider, ["a"]).processOnce({ withSweep: true }); }
        expect([released.filter((one) => one.startsWith(box) || one.startsWith(plain)).sort(), pods.size]).toEqual([[`${box} a undefined`, `${plain} a a`].sort(), 0]);
        expect((await rows()).map(({ status }) => status)).not.toContain("pending");
    });
});

it.each([
    ["never started its sandbox", async () => {}],
    ["has a pod", async ({ one }) => { await one.run(); }],
    ["has a pod that stops", async ({ one, act }) => { await one.run(); await act("requestToolsSandboxComputeStop", one.sandboxId); }],
    ["has a pod whose release is confirmed already", async ({ one, query, pods }) => {
        await one.run();
        const [{ allocation_id: allocation }] = await query("SELECT allocation_id FROM $S.tools_sandboxes WHERE sandbox_id = $1", [one.sandboxId]);
        pods.delete(allocation);
        await query(`INSERT INTO $S.tools_sandbox_cleanup (scope, sandbox_id, allocation_id, provider_id, release_payload, status, completed_at)
            VALUES ('resource', $1, $2, 'with-disks', '{}', 'completed', now())`, [one.sandboxId, allocation]);
    }],
])("the delete of a session that %s waits for a save outside the pod, with its lock, its folders and its disk", TIMEOUT, async (_, prepare) => {
    await withDisks(async ({ x, session, catalog, query, act, pods, disks, stateOf, entries, pass }) => {
        const one = await session();
        await prepare({ one, query, act, pods });
        disks.add(one.sandboxId);
        const lock = { checkoutRefs: [`chk:${one.id}`], sandboxId: one.sandboxId, sessionId: one.id, lifetimeId: one.lifetimeId, role: "control", holderId: "worker-1|save", callId: "save:1" };
        await catalog.reserveCheckoutWriterLeases({ ...lock });
        await catalog.softDeleteSession(one.id);
        for (let i = 0; i < 4; i += 1) await pass();
        expect([await catalog.transitionCheckoutWriterLeaseState({ ...lock, leaseState: "active" }), x.left, disks.has(one.sandboxId), await stateOf(one.sandboxId), (await entries(one.sandboxId)).includes("completed")]).toEqual([1, [], true, "deleting", false]);

        await catalog.releaseCheckoutWriterLeasesForCall({ ...lock, proof: "portal_write_finished" });
        for (let i = 0; i < 3; i += 1) await pass(x.minutes + 60);
        expect([disks.has(one.sandboxId), await stateOf(one.sandboxId), await entries(one.sandboxId), pods.size]).toEqual([false, "deleted", ["completed"], 0]);
        expect((await query("SELECT 1 FROM $S.checkout_writer_leases")).length).toBe(0);
    });
});

/** A Worker with its own folder providers. */
const workerWith = ({ catalog, provider, x }, workspaceProvider) => new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, listLocalProviderIds: () => [provider.id], onError: (error) => x.calls.push(error.message),
    getWorkspaceProvider: () => workspaceProvider, endOfProgram: async () => null, now: () => new Date(Date.now() + x.minutes * 60_000) });
/** A folder provider for one root. Its service keeps folders, and knows nothing of those of another one. */
function folderService(root, { holds = true } = {}) {
    const kept = new Set();
    const service = { kept, away: false, asked: [], provider: {
        listRoots: async () => [{ name: root, path: `/${root}` }],
        ensureAttached: async () => { throw new Error("unused"); }, release: async () => {},
        defaultFolders: async () => ({ extra: { files: { root, required: true } } }),
        describeForSandbox: async () => { if (holds) kept.add(`ref-${root}`); return { ok: true, workspace: { workspaceRef: `ref-${root}`, revision: "w1", workingDirectory: { folder: "work", relativePath: "" },
            folders: [{ name: "work", sourceRef: `src-${root}`, checkoutRef: holds ? `chk-${root}` : null, readOnly: false, required: true }] } }; },
        ...(holds ? {
            retainForSandbox: async () => { kept.add(`ref-${root}`); return { ok: true, workspaceRef: `ref-${root}`, workspace: null, folderSpecs: [], root }; },
            releaseSandbox: async (request) => {
                service.asked.push([request.workspaceRef, request.root, request.lifetime]);
                if (service.away) return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "The service is away.", retryable: true };
                if (request.workspaceRef !== `ref-${root}`) return { ok: false, code: "WORKSPACE_MISMATCH", message: "Never had it.", retryable: false };
                kept.delete(request.workspaceRef);
                return { ok: true };
            },
        } : {}),
    } };
    return service;
}

it("a Shared sandbox with only default folders, created by the service: a Worker with another folder service leaves its release alone", TIMEOUT, async () => {
    await withDisks(async (world) => {
        const { catalog, act, entries, x } = world;
        const [a, b] = [folderService("a"), folderService("b")];
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(world.provider);
        const service = new ToolsSandboxManagementService({ store: new CatalogToolsSandboxManagementStore(catalog), providerRegistry: providers, workspaceProvider: a.provider });
        const { sandboxId } = await service.createToolsSandbox({ ...OWNER, isAdmin: false }, { name: "defaults", profileId: "linux", idempotencyKey: randomUUID() });
        expect([...a.kept]).toEqual(["ref-a"]);
        await act("deleteToolsSandbox", sandboxId);
        for (let i = 0; i < 3; i += 1) { x.minutes += 60; await workerWith(world, b.provider).processOnce(); }
        expect([[...a.kept], b.asked]).toEqual([["ref-a"], []]);
        for (let i = 0; i < 2; i += 1) { x.minutes += 60; await workerWith(world, a.provider).processOnce(); }
        expect([[...a.kept], a.asked, await entries(sandboxId)]).toEqual([[], [["ref-a", "a", "shared"]], ["completed"]]);
    });
});

it("a Dedicated sandbox with folders of two services: each gets its own release, and only a Worker with both closes the last record", TIMEOUT, async () => {
    await withDisks(async (world) => {
        const { catalog, session, entries, x, disks } = world;
        const [a, b, home] = [folderService("a"), folderService("b"), folderService("home", { holds: false })];
        const all = combineWorkspaceProviders([a, b, home].map((one) => one.provider));
        const one = await session();
        const { workspace } = await describeWorkspaceForSandbox(all, { owner: OWNER, profileId: "linux", profileRevision: "r1", signal: new AbortController().signal,
            target: { lifetime: "dedicated", sandboxId: one.sandboxId, sessionId: one.id, rootSessionId: one.id, defaults: null,
                workspace: { schema: 1, root: "home", extra: { left: { root: "a", required: true }, right: { root: "b", required: true } } } } });
        expect(workspace.heldBy).toEqual([{ workspaceRef: "ref-a", root: "a" }, { workspaceRef: "ref-b", root: "b" }]);
        await one.run("agent", undefined, workspace);
        expect(x.got.at(-1)).not.toHaveProperty("heldBy");
        await catalog.softDeleteSession(one.id);
        const pass = async (folders) => { for (let i = 0; i < 3; i += 1) { x.minutes += 60; await workerWith(world, folders).processOnce(); } };
        for (const folders of [null, home.provider, a.provider, combineWorkspaceProviders([a.provider, home.provider])]) await pass(folders);
        expect([a.asked, b.asked, await entries(one.sandboxId), disks.has(one.sandboxId)], "no Worker without both").toEqual([[], [], ["pending"], true]);

        // One service is away: the other one is done, and the record stays.
        a.away = true;
        await pass(all);
        expect([[...a.kept], [...b.kept], await entries(one.sandboxId)]).toEqual([["ref-a"], [], ["pending"]]);
        a.away = false;
        await pass(all);
        expect([[...a.kept], await entries(one.sandboxId), a.asked[0], b.asked[0]]).toEqual([[], ["completed"], ["ref-a", "a", "dedicated"], ["ref-b", "b", "dedicated"]]);
    });
});
