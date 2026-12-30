/**
 * What an ended session (completed, cancelled or failed) leaves in its sandbox: its commands end with it, as on the Worker, and
 * a Dedicated sandbox stops. Also what a Stop ends: the commands of its turn. PostgreSQL, and the real processes of the supervised provider. The clock belongs to the test.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { PgSessionCatalog, SessionManager, ToolsSandboxCleanupProcessor, ToolsSandboxDispatcher, ToolsSandboxProviderError, ToolsSandboxProviderRegistry, computeToolsSandboxCatalogDigest,
    computeToolsSandboxInputHash, createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore, withCheckoutWriterReservation } from "../../dist/index.js";
import { CALL_DID_NOT_START, CALL_MAY_STILL_RUN, CALL_WAS_CUT, EndCommands, ordersEnd } from "../../dist/tools-sandbox-call-end.js";

import { ManagedSession } from "../../dist/index.js";
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "ended-owner" };
const TOOLS = [{ name: "spawn_tree", inputSchema: { type: "object" } }];
const CATALOG = { ref: "proc-runtime24:r1:agent", digest: computeToolsSandboxCatalogDigest(TOOLS), tools: TOOLS };
const soon = { timeout: 10_000, interval: 50 };

/** Sessions with their Workers, and the cleanup pass. `shared`: all in one Shared sandbox. `limits`: for the dispatchers. */
async function withSessions({ shared = false, limits = {} }, run) {
    const env = getEnv();
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const work = mkdtempSync(join(tmpdir(), "ps-ended-"));
    const processes = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:work": work } });
    const query = async (sql, args = []) => (await catalog.pool.query(sql.replaceAll("$S", `"${env.cmsSchema}"`), args)).rows;
    /** The pod does not confirm an end, and does not say what runs. */
    const pod = { silent: false, staysThere: false, membersStay: false, cancelFails: false, releasesAtOnce: false };
    const stillThere = () => new ToolsSandboxProviderError({ code: "RELEASE_UNCONFIRMED", retryable: true, message: "The pod is still there." });
    const seen = Object.assign(Object.create(processes), { releaseSession: async request => {
        if (pod.staysThere || pod.membersStay) throw stillThere();
        return await processes.releaseSession(request);
    }, stop: async request => {
        if (pod.staysThere) throw stillThere();
        return await processes.stop(request);
    }, acquire: async request => {
        const handle = await processes.acquire(request);
        const answer = work => async (...args) => { if (pod.silent) throw new Error("no answer"); return await work(...args); };
        return { ...handle, sandbox: { ...handle.sandbox, cancel: answer(async (...args) => {
            if (pod.cancelFails) throw new ToolsSandboxProviderError({ code: "RELEASE_UNCONFIRMED", retryable: true, message: "The command did not end." });
            return await handle.sandbox.cancel(...args);
        }), lookup: answer(handle.sandbox.lookup) } };
    } });
    let now = Date.now();
    const cleanup = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => seen, listLocalProviderIds: () => [processes.id], observeIntervalMs: 1_000, now: () => new Date(now),
        // There is no program here. So a session has ended when its row says so.
        endOfProgram: async () => { await pod.whileAsked?.(); return "missing"; } });
    let sandboxId;
    if (shared) {
        const { sandbox } = await catalog.reserveSharedToolsSandbox({ owner: OWNER, requestKey: randomUUID(), inputHash: computeToolsSandboxInputHash("create", {}), name: "ended",
            providerId: processes.id, profileId: "proc-runtime24", profileRevision: "r1" });
        ({ sandboxId } = await catalog.completeSharedToolsSandboxRetention({ sandboxId: sandbox.sandboxId, workspaceRef: "ws:ended", workspaceRevision: "w1" }));
    }
    const session = async (checkoutRef = `chk:${randomUUID()}`) => {
        const id = randomUUID();
        await catalog.createSession(id, { owner: OWNER, ...(shared ? { toolsSandbox: { kind: "shared", sandboxId } } : { toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            resolvedToolsSandboxProfile: { providerId: processes.id, profileId: "proc-runtime24", profileRevision: "r1" } }) });
        await catalog.updateSession(id, { orchestrationId: `session-${id}` });
        const box = (await catalog.requireSessionSandboxBinding(id)).sandboxId;
        const workspace = { workspaceRef: shared ? "ws:ended" : `ws:${box}`, revision: "w1", workingDirectory: { folder: "work", relativePath: "" },
            folders: [{ name: "work", sourceRef: "src:work", checkoutRef, readOnly: false, required: true }] };
        const worker = { dead: false, offline: false, sendsNothing: false, losesReply: false, overtaken: false, cutsTurns: false };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(Object.assign(Object.create(processes), { acquire: async request => {
            const handle = await processes.acquire(request);
            // A dead Worker hears no answer.
            return { ...handle, sandbox: { ...handle.sandbox, invoke: async (...args) => {
                if (worker.sendsNothing) await new Promise(() => {});
                // Another Worker has the session now, and the sandbox says so when the turn is stopped.
                if (worker.overtaken) return await new Promise((_resolve, reject) => { args[1].addEventListener("abort", () =>
                    reject(new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "A newer Worker has the channel." }))); });
                // The Worker shuts down: the call gives up at the abort of its turn, and its command goes on.
                if (worker.cutsTurns) return await new Promise((_resolve, reject) => {
                    handle.sandbox.invoke(args[0], new AbortController().signal).catch(() => {});
                    args[1].addEventListener("abort", () => reject(new Error("The turn was cut.")));
                });
                if (worker.offline) throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "The connection broke." });
                if (worker.losesReply) {
                    await handle.sandbox.invoke(...args);
                    throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "The connection broke." });
                }
                try { return await handle.sandbox.invoke(...args); } finally { if (worker.dead) await new Promise(() => {}); } } } };
        } }));
        const dispatcherOf = (ownerId, registry = providers) => new ToolsSandboxDispatcher({ providers: registry, authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog), writerLeases: createCmsCheckoutWriterLeaseStore(catalog), ownerId, ...limits,
            releaseStoppedSandbox: sandbox => { now = Math.max(now, Date.now()); if (pod.releasesAtOnce) cleanup.processOnce({ sandboxId: sandbox, limit: 1 }).catch(() => {}); } });
        const dispatcher = dispatcherOf(`worker-${id}`);
        /** The signal of each turn. */
        const turns = new Map();
        const signalOf = turnId => { if (!turns.has(turnId)) turns.set(turnId, new AbortController()); return turns.get(turnId).signal; };
        const target = { sessionId: id, catalog: CATALOG, workspace };
        return {
            id, worker, channels: () => dispatcher._channels.size,
            /** "leader_exit": the call has its result, and its command goes on. "block": the call waits for the command. */
            command: (jobTag, mode = "leader_exit", turnId = null, { by = dispatcher, executionClass = "write", role = "agent", ...rest } = {}) => by.invoke({ sessionId: id, role, callId: jobTag, turnId,
                sourceCallId: jobTag, name: "spawn_tree", arguments: { mode, jobTag }, executionClass, catalog: CATALOG, workspace, signal: signalOf(turnId), ...rest }),
            end: async state => { await catalog.updateSession(id, { state }); now = Math.max(now, Date.now()); },
            box: () => catalog.getToolsSandbox(box),
            state: async () => (await catalog.getToolsSandbox(box)).computeState,
            row: async callId => { const [{ status, job_tree_state: tree }] = await query("SELECT status, job_tree_state FROM $S.managed_tool_calls WHERE session_id = $1 AND call_id = $2", [id, callId]); return `${status}, ${tree}`; },
            dispatcher, target,
            /** An order, as a Stop, or only the end of the run, as a Worker that shuts down. */
            abort: turnId => turns.get(turnId).abort(worker.cutsTurns ? undefined : new EndCommands("Stopped.")),
            /** What SessionManager does after a Stop. */
            stop: async turnId => {
                const own = dispatcher.channelOfTurn(signalOf(turnId));
                return own ? await dispatcher.endCalls({ ...target, which: call => call.turnId === turnId, own }) : null;
            },
            /** Another Worker, which gets the answers of the sandbox. */
            otherWorker: () => {
                const registry = new ToolsSandboxProviderRegistry();
                registry.register(processes);
                return dispatcherOf(`next-${id}`, registry);
            },
            /** The person stops the sandbox. */
            stopSandbox: async () => {
                const asked = await catalog.listToolsSandboxOpenCalls(box);
                const answer = await catalog.requestToolsSandboxComputeStop({ sandboxId: box, expectedVersion: (await catalog.getToolsSandbox(box)).version, isAdmin: true });
                expect(asked, "what a person reads before the stop is what ends").toEqual(answer.endedCalls);
                return answer;
            },
            /** The look at the start of the next turn. */
            nextTurn: async (giveUp, turnId = "9.9") => await dispatcherOf(`turn-${id}`).reconcileOutstandingCalls({ ...target, role: "agent", turnId, ...(giveUp ? { giveUp } : {}) }),
            member: async () => { const { lifetimeId, agentLeaseEpoch } = await catalog.requireSessionSandboxBinding(id); return { sandboxId: box, sessionId: id, lifetimeId, leaseEpoch: agentLeaseEpoch }; },
            channel: async () => (({ agentOwnerId, agentLeaseEpoch }) => ({ agentOwnerId, agentLeaseEpoch }))(await catalog.requireSessionSandboxBinding(id)),
            /** The next turn runs on another Worker. */
            nextWorker: async () => await dispatcherOf(`next-${id}`).reconcileRunningJobs({ ...target, role: "agent" }),
            /** The call was cut, and its command still runs. */
            cut: async callId => await catalog.completeManagedToolCall({ sandboxId: box, lifetimeId: (await catalog.requireSessionSandboxBinding(id)).lifetimeId, role: "agent", callId, executionClass: "write",
                status: "failed", jobTreeState: "running", outcome: { end: "noResult", error: CALL_WAS_CUT } }),
            /** What the portal reads about the end of each call. */
            ends: async () => (await query("SELECT data FROM $S.session_events WHERE session_id = $1 AND event_type = 'tool.execution_complete' ORDER BY seq", [id])).map(({ data }) => [data.toolCallId, data.error ?? "a result"]),
        };
    };
    try {
        await run({ session, processes, pod, catalog, query, alive: tag => processes.observeJobTreeAlive(tag),
            /** Nothing happened in the sandbox for days. */
            idleStop: async member => {
                const { listProfiles } = SupervisedProcessToolsSandboxProvider.prototype;
                processes.listProfiles = async () => (await listProfiles.call(processes)).map(profile => ({ ...profile, idleTimeoutSeconds: 600 }));
                await query("UPDATE $S.tools_sandboxes SET last_activity_at = now() - interval '3 days'");
                await query("UPDATE $S.managed_tool_calls SET updated_at = now() - interval '3 days'");
                for (let round = 0; round < 2; round += 1) { now += 62_000; await cleanup.processOnce(); }
                return await member.state();
            },
            /** The clock of the pass is never behind the database, which took the order: a slow machine needs seconds until here. */
            pass: async (minutes = 0) => { now = Math.max(now, Date.now()) + minutes * 60_000 + 2_000; await cleanup.processOnce(); },
            checkouts: async () => (await query("SELECT checkout_ref, lease_state FROM $S.checkout_writer_leases ORDER BY 1")).map(row => `${row.checkout_ref} ${row.lease_state}`) });
    } finally {
        await processes.shutdownAll();
        await catalog.close();
        rmSync(work, { recursive: true, force: true });
    }
}

for (const state of ["completed", "cancelled", "failed"]) {
    it(`Dedicated, ${state}: an endless command ends with its session, and the pod stops in the same pass`, { timeout: 60_000 }, async () => {
        await withSessions({}, async ({ session, alive, pass, checkouts }) => {
            const one = await session();
            await one.command("serve");
            await one.end(state);
            expect([await alive("serve"), await one.state()]).toEqual([true, "running"]);
            await pass();
            expect([await alive("serve"), await one.state(), await one.row("serve"), await checkouts()]).toEqual([false, "stopped", "completed, exited", []]);
        });
    });
}

it("a session that did not end keeps its command, also after days", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, alive, pass }) => {
        const one = await session();
        await one.command("serve");
        for (const state of ["running", "idle", "waiting"]) {
            await one.end(state);
            await pass(3 * 24 * 60);
            expect([state, await alive("serve"), await one.state(), await one.row("serve")]).toEqual([state, true, "running", "completed, running"]);
        }
    });
});

it("Shared: only the command of the ended member ends, its checkout is free, and the sandbox goes on", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, alive, pass, checkouts }) => {
        const [ended, other] = [await session("chk:a"), await session("chk:b")];
        await ended.command("ended-serve");
        await other.command("other-serve");
        const next = await session("chk:a");
        await expect(next.command("next")).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
        await ended.end("completed");
        await pass();
        expect([await alive("ended-serve"), await alive("other-serve"), await ended.state(), await checkouts()]).toEqual([false, true, "running", ["chk:b job_running"]]);
        await next.command("again");
        await pass(24 * 60);
        expect([await alive("other-serve"), await other.state()]).toEqual([true, "running"]);
    });
});

it.each([[false, "stopped"], [true, "running"]])(
    "a call whose Worker died ends in the next pass (Shared: %s)", { timeout: 60_000 }, async (shared, state) => {
        await withSessions({ shared }, async ({ session, processes, alive, pass }) => {
            const one = await session();
            one.command("write", "block").catch(() => {});
            await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
            one.worker.dead = true;
            await one.end("cancelled");
            await pass();
            // The pod says how the write ended. Then a Dedicated one stops.
            expect([await alive("write"), await one.row("write"), await one.state()]).toEqual([false, "completed, exited", state]);
        });
    });

it("a write that was cut does not hold the pod of an ended session, and its lock ends with the pod", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, pass, checkouts }) => {
        const one = await session("chk:a");
        one.command("write", "block").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        // The program in the pod starts again: nobody knows what the write did.
        await processes.simulateChannelRestart((await one.box()).allocationId, { confirmPriorStartsExited: true });
        await one.end("completed");
        await pass();
        expect([await one.row("write"), await one.state(), await checkouts()]).toEqual(["cancelled, exited", "stopped", []]);
    });
});

it("Shared: a command that was cut and still runs keeps its lock, and ends with its session", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, processes, alive, pass, checkouts }) => {
        const one = await session("chk:a");
        one.command("write", "block").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        await one.cut("write");
        await one.end("idle");
        await pass(24 * 60);
        expect([await alive("write"), await one.row("write")]).toEqual([true, "failed, running"]);
        await one.end("completed");
        await pass();
        expect([await alive("write"), await one.row("write"), await one.state(), await checkouts()]).toEqual([false, "completed, exited", "running", []]);
    });
});

it("the pod of an ended session stops also when it does not answer, 10 minutes after the order to its commands", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, pod, alive, pass, checkouts }) => {
        const one = await session("chk:a");
        await one.command("serve");
        one.command("write", "block").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        pod.silent = true;
        await one.end("failed");
        await pass();
        expect(await one.state()).toBe("running");
        await pass(11);
        // The pod is gone, which proves the end of both.
        expect([await alive("serve"), await alive("write"), await one.state(), await one.row("serve"), await one.row("write"), await checkouts()])
            .toEqual([false, false, "stopped", "completed, exited", "cancelled, exited", []]);
    });
});

it("a session that works again before its sandbox is locked keeps it", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, pod, query, alive, pass }) => {
        const one = await session();
        await one.command("serve");
        await one.end("completed");
        // The session changes after the pass chose its sandbox.
        let chosen = 0;
        pod.whileAsked = async () => { chosen += 1; await query("UPDATE $S.sessions SET state = 'running' WHERE session_id = $1", [one.id]); };
        await pass();
        expect([chosen, await alive("serve"), await one.state(), await one.row("serve")]).toEqual([1, true, "running", "completed, running"]);
    });
});

it("Shared: the row of an ended member stays open while its command runs", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, pod, alive, pass }) => {
        const one = await session();
        await one.command("serve");
        await one.end("completed");
        pod.silent = true;
        await pass(24 * 60);
        expect([await alive("serve"), await one.state(), await one.row("serve")]).toEqual([true, "running", "completed, running"]);
        pod.silent = false;
        await pass();
        expect([await alive("serve"), await one.state(), await one.row("serve")]).toEqual([false, "running", "completed, exited"]);
    });
});

it("a Stop ends the commands that its turn started, and not those of other turns", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, alive, checkouts }) => {
        const one = await session("chk:a");
        for (const [tag, turn] of [["earlier", "0.1"], ["first", "0.11"], ["second", "0.11"], ["other-epoch", "1.11"]]) await one.command(tag, "leader_exit", turn);
        await one.stop("0.11");
        expect([await alive("earlier"), await alive("first"), await alive("second"), await alive("other-epoch")]).toEqual([true, false, false, true]);
        expect([await one.row("first"), await one.row("earlier"), await one.state(), await checkouts()]).toEqual(["completed, exited", "completed, running", "running", ["chk:a job_running"]]);
    });
});

it("a Stop ends the commands of its turn also when a later call of the turn lost the connection", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, alive }) => {
        const one = await session();
        await one.command("serve", "leader_exit", "0.1");
        one.worker.offline = true;
        await expect(one.command("later", "leader_exit", "0.1")).rejects.toThrow();
        one.worker.offline = false;
        expect([one.channels(), await alive("serve")]).toEqual([0, true]);
        await one.stop("0.1");
        expect([await alive("serve"), await one.row("serve")]).toEqual([false, "completed, exited"]);
    });
});

it("a delayed cancel of an old Worker leaves the next Worker its channel and its commands", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, alive }) => {
        const one = await session();
        one.command("view", "block", "0.7", { executionClass: "read" }).catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("view")).toBe(true), soon);
        // The database of the old Worker answers late.
        const authority = one.dispatcher._authority;
        const readBinding = authority.requireSessionSandboxBinding;
        let answer;
        const late = new Promise(resolve => { answer = resolve; });
        authority.requireSessionSandboxBinding = async (...args) => { await late; return await readBinding.apply(authority, args); };
        const stop = one.stop("0.7").catch(error => error.code);
        const next = one.otherWorker();
        await next.reconcileOutstandingCalls({ ...one.target, role: "agent" });
        await one.command("serve", "leader_exit", "0.7", { by: next });
        const channel = await one.channel();
        answer();
        expect(await stop).toBe("STALE_EPOCH");
        expect([await alive("serve"), await one.row("serve"), await one.channel()]).toEqual([true, "completed, running", channel]);
    });
});

it("after a restart, a Stop ends the command of the first attempt also when the new attempt made no call", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, alive }) => {
        const one = await session();
        await one.command("serve", "leader_exit", "0.7");
        const next = one.otherWorker();
        const { signal } = new AbortController();
        await next.reconcileOutstandingCalls({ ...one.target, role: "agent", signal });
        expect(await alive("serve")).toBe(true);
        const own = next.channelOfTurn(signal);
        expect(own?.leaseEpoch).toBe((await one.channel()).agentLeaseEpoch);
        const { left } = await next.endCalls({ ...one.target, which: call => call.turnId === "0.7", own });
        expect([left, await alive("serve"), await one.row("serve")]).toEqual([[], false, "completed, exited"]);
    });
});

it("after a Stop, the portal gets the end of each call once, also when several end the turn at the same time", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, alive }) => {
        const one = await session();
        const calls = ["write", "view"].map(tag => one.command(tag, "block", "0.7", { executionClass: tag === "view" ? "read" : "write" }).catch(() => {}));
        await vi.waitFor(async () => { for (const tag of ["write", "view"]) expect(await processes.observeJobStarted(tag)).toBe(true); }, soon);
        one.abort("0.7");
        await Promise.all([...calls, one.stop("0.7"), one.stop("0.7"), one.stop("0.7")]);
        expect((await one.ends()).sort()).toEqual([["view", "a result"], ["write", "a result"]]);
        expect([await alive("write"), await alive("view")]).toEqual([false, false]);
    });
});

it("a Worker that shuts down leaves the open write of its turn to the next Worker", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, checkouts }) => {
        const one = await session("chk:a");
        one.worker.cutsTurns = true;
        const call = one.command("write", "block", "0.7").catch(error => error.message);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.abort("0.7");
        expect(await call).toBe("The turn was cut.");
        expect([await one.row("write"), await checkouts()]).toEqual(["pending, running", ["chk:a active"]]);
    });
});

it("a call does not wait for its cancel mark longer than 5 seconds while somebody holds its row", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, catalog }) => {
        const one = await session();
        one.worker.overtaken = true;
        const call = one.command("view", "block", "0.7", { executionClass: "read" }).catch(error => error.code);
        await vi.waitFor(async () => expect(await one.row("view")).toBe("pending, running"), soon);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const holder = await catalog.pool.connect();
        try {
            await holder.query("BEGIN");
            await holder.query(`SELECT 1 FROM "${getEnv().cmsSchema}".managed_tool_calls WHERE session_id = $1 FOR UPDATE`, [one.id]);
            const start = performance.now();
            one.abort("0.7");
            expect(await call).toBe("STALE_EPOCH");
            expect(performance.now() - start).toBeLessThan(8_000);
            expect(await one.dispatcher.awaitPendingCancelMarks(0)).toBe(false);
            expect(warn.mock.calls.flat().filter(text => String(text).includes("without its cancel mark"))).toHaveLength(1);
        } finally {
            await holder.query("ROLLBACK");
            holder.release();
            warn.mockRestore();
        }
    });
});

it("a turn before its model run ends the calls of its attempts, starts none again, and the portal gets each end", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, alive, checkouts }) => {
        const one = await session("chk:a");
        await one.command("serve", "leader_exit", "0.3");
        await one.command("other-turn", "leader_exit", "0.1");
        one.command("write", "block", "0.4").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.sendsNothing = true;
        one.command("never-sent", "block", "0.4").catch(() => {});
        await vi.waitFor(async () => expect(await one.row("never-sent")).toBe("pending, running"), soon);
        const next = one.otherWorker();
        const turnIds = ["0.3", "0.4"];
        const which = call => turnIds.includes(call.turnId);
        // The new Worker lost the session at once: nothing changes.
        const before = await one.channel();
        expect(await next.endCalls({ ...one.target, which, mayAct: () => false })).toEqual({ left: expect.arrayContaining(["serve", "write", "never-sent"]) });
        expect([await one.channel(), await alive("serve"), await alive("write")]).toEqual([before, true, true]);
        // It loses it after it took the channel.
        let asked = 0;
        await next.endCalls({ ...one.target, which, mayAct: () => (asked += 1) < 3 });
        expect([await alive("serve"), await alive("write"), await one.row("write")]).toEqual([true, true, "pending, running"]);

        expect((await next.endCalls({ ...one.target, which })).left).toEqual([]);
        expect([await one.row("write"), await one.row("never-sent")]).toEqual(["completed, exited", "cancelled, exited"]);
        expect((await one.ends()).sort()).toEqual([["never-sent", CALL_DID_NOT_START], ["write", "a result"]]);
        expect([await alive("serve"), await alive("write"), await processes.observeJobStarted("never-sent"), await alive("other-turn")]).toEqual([false, false, false, true]);
        expect(await checkouts()).toEqual(["chk:a job_running"]);
    });
});

it("a Stop does not take the channel from a Worker that has it now", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, alive }) => {
        const one = await session();
        await one.command("serve", "leader_exit", "0.1");
        await one.nextWorker();
        await expect(one.stop("0.1")).rejects.toMatchObject({ code: "STALE_EPOCH" });
        expect(await alive("serve")).toBe(true);
    });
});

it.each([[true, []], [false, ["commands of 7"]]])("after a Stop, the turn ends its commands itself; the manager does it only for a turn that does not end (%s)", { timeout: 30_000 }, async (ends, expected) => {
    const steps = [];
    const turn = { turnIndex: 7, startedAt: Date.now() };
    const managed = { active: turn, getActiveTurn() { return this.active; }, requestStop: () => {}, cancelBackgroundTasks: async () => 0,
        getRunGeneration: () => 1, forceSettleTurn: () => {}, markRunUnsettled: () => {},
        abort() { if (ends) setTimeout(() => { this.active = null; }, 50); },
        endSandboxCommandsOfTurn: async ended => { steps.push(`commands of ${ended.turnIndex}`); } };
    const manager = Object.assign(Object.create(SessionManager.prototype), { sessions: new Map([["one", managed]]), invalidateWarmSession: async () => {} });
    expect(await manager.abortWarmSessionTurn("one", { reason: "Stopped", cancelTurnTasks: true, unwindGraceMs: 300 })).toEqual({ outcome: ends ? "stopped" : "stop_forced", turnIndex: 7 });
    expect(steps).toEqual(expected);
});

it("a person stops the sandbox while a command hangs: the clone stays locked for others until the pod is proven gone", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, pod, alive, pass, checkouts }) => {
        const [one, other] = [await session("chk:a"), await session("chk:a")];
        one.command("hang", "block", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("hang")).toBe(true), soon);
        one.worker.dead = true;
        pod.staysThere = true;
        expect(await one.stopSandbox()).toMatchObject({ stopped: false, endedCalls: [{ callId: "hang", sessionId: one.id, toolName: "spawn_tree" }] });
        // The old pod still writes: neither the pass nor the next turn of the session may free the clone.
        for (const look of [() => pass(), () => one.nextTurn(), () => pass(1), () => one.nextTurn()]) {
            const answer = await look();
            // The turn asks once, and goes on.
            if (answer) expect(answer).toMatchObject({ blocked: false, resolved: [], runningCalls: [{ callId: "hang" }] });
            expect([await alive("hang"), await one.state(), await one.row("hang"), await checkouts()]).toEqual([true, "stopping", "pending, running", ["chk:a active"]]);
            await expect(other.command("write")).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
        }
        // The turn that started it waits for it, and a Stop ends the wait.
        let stopped = false;
        let ended = false;
        const [waits, givesUp] = [one.nextTurn(() => false, "0.1"), one.nextTurn(() => stopped, "0.1")];
        waits.then(() => { ended = true; });
        stopped = true;
        expect(await givesUp).toMatchObject({ blocked: false, runningCalls: [{ callId: "hang" }] });
        expect(ended).toBe(false);
        pod.staysThere = false;
        await pass(1);
        expect(await waits).toMatchObject({ resolved: [{ callId: "hang", status: "failed", error: CALL_WAS_CUT, wasCut: true }], runningCalls: [] });
        expect([await alive("hang"), await one.state(), await one.row("hang"), await checkouts(), await one.ends()]).toEqual([false, "stopped", "failed, exited", [], [["hang", CALL_WAS_CUT]]]);
        await other.command("write");
        expect(await checkouts()).toEqual(["chk:a job_running"]);
    });
});

it("while a pod stops, a read is given up at the start of a turn, and its tree stays open only for a read that has its result", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, pod, alive, pass }) => {
        const one = await session("chk:a");
        const reads = async () => [await one.row("tail"), await one.row("view"), await alive("tail"), await alive("view")];
        await one.command("tail", "leader_exit", "0.1", { executionClass: "read" });
        one.command("view", "block", "0.1", { executionClass: "read" }).catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("view")).toBe(true), soon);
        one.worker.dead = true;
        pod.staysThere = true;
        await one.stopSandbox();
        expect(await reads()).toEqual(["completed, running", "pending, running", true, true]);
        expect(await one.nextTurn()).toMatchObject({ blocked: false, resolved: [{ callId: "view", status: "failed" }] });
        expect(await reads()).toEqual(["completed, running", "failed, exited", true, true]);
        pod.staysThere = false;
        await pass(1);
        expect(await reads()).toEqual(["completed, exited", "failed, exited", false, false]);
        expect((await one.nextTurn()).blocked).toBe(false);
    });
});

it("when the time of a turn is over, no further look at a command starts, and no row changes", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, alive }) => {
        const one = await session();
        for (const tag of ["serve", "watch"]) await one.command(tag, "leader_exit", "0.1");
        one.command("write", "block", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        const looks = [];
        const acquire = processes.acquire.bind(processes);
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, lookup: async (ref, signal) => { looks.push(ref.callId); return await handle.sandbox.lookup(ref, signal); } } };
        };
        expect(await one.nextTurn(() => looks.length > 0, "0.1")).toMatchObject({ blocked: false, runningCalls: [{ callId: "write" }] });
        expect(looks).toHaveLength(1);
        for (const [tag, row] of [["serve", "completed, running"], ["watch", "completed, running"], ["write", "pending, running"]]) {
            expect([await one.row(tag), await alive(tag)]).toEqual([row, true]);
        }
    });
});

it("a closed call without a proof of its end is still named, until the pod is gone", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes }) => {
        const one = await session();
        one.command("look", "block", "0.1", { executionClass: "read" }).catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("look")).toBe(true), soon);
        one.worker.dead = true;
        await processes.simulateChannelRestart((await one.box()).allocationId);
        const next = one.otherWorker();
        for (let tries = 0; tries < 2; tries += 1) {
            expect((await next.endCalls({ ...one.target, which: () => true })).left).toEqual(["look"]);
            expect(await one.row("look")).toBe("cancelled, unknown");
        }
    });
});

it("a cancel mark outlives the result: the pass asks for the end again, until the last process is gone", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog, pod, alive, pass, checkouts }) => {
        const one = await session("chk:a");
        one.worker.dead = true;
        one.command("write", "leader_exit", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        const { sandboxId, lifetimeId } = await one.member();
        await catalog.markManagedToolCallCancelRequested({ sandboxId, lifetimeId, role: "agent", callId: "write" });
        await one.end("idle");
        pod.cancelFails = true;
        await vi.waitFor(async () => { await pass(); expect(await one.row("write")).toBe("completed, running"); }, soon);
        await one.end("running");
        await pass(1);
        expect([await alive("write"), await checkouts()]).toEqual([true, ["chk:a job_running"]]);
        pod.cancelFails = false;
        await pass(1);
        expect([await alive("write"), await one.row("write"), await checkouts()]).toEqual([false, "completed, exited", []]);
    });
});

it("nobody waits for a call of the portal after its time limit: the pass ends what a dead portal left", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, alive, pass, checkouts }) => {
        const one = await session("chk:a");
        processes.supportedToolsByRole.control = processes.supportedToolsByRole.agent;
        one.command("restore", "block", null, { role: "control" }).catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("restore")).toBe(true), soon);
        one.worker.dead = true;
        await one.end("running");
        await pass(1);
        expect([await alive("restore"), await one.row("restore")]).toEqual([true, "pending, running"]);
        await pass(3);
        expect([await alive("restore"), await checkouts()]).toEqual([false, []]);
    });
});

/** The sandbox cannot be reached until the returned function is called. */
function goAway(processes) {
    const { acquire } = processes;
    processes.acquire = async () => { throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "The connection broke." }); };
    return () => { processes.acquire = acquire; };
}

it("a Stop outlives a sandbox that is away: the pass ends the background command once it is back", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, alive, pass, checkouts }) => {
        const one = await session("chk:a");
        await one.command("serve", "leader_exit", "0.1");
        const { lifetimeId } = await one.member();
        const comesBack = goAway(processes);
        one.dispatcher.drainChannel(one.id, lifetimeId, "agent");
        await one.stop("0.1").catch(() => {});
        comesBack();
        await one.end("idle");
        await pass(1);
        expect([await alive("serve"), await one.row("serve"), await checkouts()]).toEqual([false, "completed, exited", []]);
    });
});

it("a call whose turn ends while it reads the answer of the sandbox closes its row with that answer", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session }) => {
        const one = await session();
        one.worker.losesReply = true;
        const { _verifyCurrentChannelAuthority: verify, _ask: ask } = one.dispatcher;
        let answered = false;
        one.dispatcher._ask = async function (...args) { const asked = await ask.apply(this, args); answered = "answer" in asked; return asked; };
        one.dispatcher._verifyCurrentChannelAuthority = async function (...args) { await verify.apply(this, args); if (answered) one.abort("0.7"); };
        expect(await one.command("write", "leader_exit", "0.7")).toMatchObject({ exitCode: 0 });
        expect(answered).toBe(true);
        expect([await one.row("write"), await one.ends()]).toEqual(["completed, running", [["write", "a result"]]]);
        one.dispatcher._verifyCurrentChannelAuthority = verify;
        await one.stop("0.7");
        expect([await one.row("write"), await one.ends()]).toEqual(["completed, exited", [["write", "a result"]]]);
    });
});

it("a call takes the result that somebody else wrote down, also while the sandbox is away", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog }) => {
        const one = await session();
        one.worker.losesReply = true;
        const { sandboxId, lifetimeId } = await one.member();
        let comesBack;
        const { observeJobStarted } = processes;
        const call = one.command("write", "block", "0.7").catch(error => error);
        await vi.waitFor(async () => expect(await observeJobStarted.call(processes, "write")).toBe(true), soon);
        comesBack = goAway(processes);
        await processes.simulateChannelRestart((await one.box()).allocationId);
        await new Promise(resolve => { setTimeout(resolve, 500); });
        await catalog.completeManagedToolCall({ sandboxId, lifetimeId, role: "agent", callId: "write", status: "completed", jobTreeState: "exited", outcome: { exitCode: 7 } });
        const late = setTimeout(() => one.abort("0.7"), 5_000);
        expect(await call).toMatchObject({ exitCode: 7 });
        clearTimeout(late);
        comesBack();
    });
});

it("a mark that fails stops neither the end of its own call nor that of the others", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, catalog, alive }) => {
        const one = await session();
        for (const tag of ["first", "second"]) await one.command(tag, "leader_exit", "0.7");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const holder = await catalog.pool.connect();
        try {
            await holder.query("BEGIN");
            await holder.query(`SELECT 1 FROM "${getEnv().cmsSchema}".managed_tool_calls WHERE call_id = 'first' FOR UPDATE`);
            const end = one.stop("0.7").catch(() => {});
            await vi.waitFor(async () => expect([await alive("first"), await alive("second")]).toEqual([false, false]), soon);
            await holder.query("ROLLBACK");
            await end;
        } finally {
            holder.release();
            warn.mockRestore();
        }
        expect([await one.row("first"), await one.row("second")]).toEqual(["completed, exited", "completed, exited"]);
    });
});

it.each([[false, "completed, running", { exitCode: 0 }], [true, "cancelled, unknown", { message: CALL_MAY_STILL_RUN }]])("a database that fails after the result came is no answer: the call asks again, and after the end of its turn (%s) it says that it may still run", { timeout: 60_000 }, async (stopped, row, result) => {
    await withSessions({}, async ({ session }) => {
        const one = await session();
        const verify = one.dispatcher._verifyCurrentChannelAuthority;
        let fails = 1;
        one.dispatcher._verifyCurrentChannelAuthority = async function (...args) {
            if (stopped) one.abort("0.7");
            if ((fails -= 1) >= 0) throw new Error("Connection terminated unexpectedly");
            return await verify.apply(this, args);
        };
        expect(await one.command("write", "leader_exit", "0.7").catch(error => error)).toMatchObject(result);
        expect(await one.row("write")).toBe(row);
    });
});

it("the last question of the portal takes the result that somebody wrote down meanwhile", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog }) => {
        const one = await session();
        processes.supportedToolsByRole.control = processes.supportedToolsByRole.agent;
        one.worker.losesReply = true;
        const { sandboxId, lifetimeId } = await one.member();
        const { acquire } = processes;
        let first = true;
        processes.acquire = async function (request) {
            const handle = await acquire.call(this, request);
            if (first) { first = false; return handle; }
            await catalog.completeManagedToolCall({ sandboxId, lifetimeId, role: "control", callId: "restore", status: "completed", jobTreeState: "exited", outcome: { exitCode: 7 } });
            return { ...handle, sandbox: { ...handle.sandbox, lookup: async () => { throw new Error("The connection broke."); } } };
        };
        one.dispatcher._askUntilAnswered = ((asks) => function (...args) { one.abort(null); return asks.apply(this, args); })(one.dispatcher._askUntilAnswered);
        expect(await one.command("restore", "leader_exit", null, { role: "control" })).toMatchObject({ exitCode: 7 });
    });
});

it("the pass writes down the end of a cancelled read too", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, processes, pass }) => {
        const one = await session();
        one.command("look", "block", "0.1", { executionClass: "read" }).catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("look")).toBe(true), soon);
        one.worker.dead = true;
        await processes.simulateChannelRestart((await one.box()).allocationId);
        await one.otherWorker().endCalls({ ...one.target, which: () => true });
        expect(await one.row("look")).toBe("cancelled, unknown");
        const acquire = processes.acquire.bind(processes);
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, lookup: async () => ({ status: "unknown", jobTreeState: "exited" }) } };
        };
        await pass(1);
        expect(await one.row("look")).toBe("cancelled, exited");
    });
});

it("a turn that asks about its write takes the result that somebody else wrote down", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog }) => {
        const one = await session();
        one.command("write", "block", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        const { sandboxId, lifetimeId } = await one.member();
        let over = false;
        const asks = one.nextTurn(() => over, "0.1");
        await new Promise(resolve => { setTimeout(resolve, 500); });
        await catalog.completeManagedToolCall({ sandboxId, lifetimeId, role: "agent", callId: "write", status: "completed", jobTreeState: "exited", outcome: { exitCode: 7 } });
        setTimeout(() => { over = true; }, 8_000);
        expect(await asks).toMatchObject({ blocked: false, resolved: [{ callId: "write", status: "completed", outcome: { exitCode: 7 } }] });
    });
});

it("no answer at the start of a turn means the same as inside it: the turn asks on, and does not fail", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes }) => {
        const one = await session();
        one.worker.dead = true;
        one.command("write", "leader_exit", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        const acquire = processes.acquire.bind(processes);
        let away = 2;
        processes.acquire = async request => {
            if (away-- > 0) throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "The connection broke." });
            return await acquire(request);
        };
        const since = Date.now();
        expect(await one.nextTurn(() => Date.now() > since + 15_000, "0.1")).toMatchObject({ blocked: false, resolved: [{ callId: "write", status: "completed" }] });
    });
});

it("a stop of the sandbox ends the background commands of all its sessions and names them, and nobody has to confirm", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, alive, pass, checkouts }) => {
        const [one, other] = [await session("chk:a"), await session("chk:b")];
        await one.command("serve");
        await other.command("watch");
        expect((await one.stopSandbox()).endedCalls).toEqual([{ callId: "serve", sessionId: one.id, toolName: "spawn_tree" }, { callId: "watch", sessionId: other.id, toolName: "spawn_tree" }]);
        await pass();
        expect([await alive("serve"), await alive("watch"), await one.state(), await checkouts()]).toEqual([false, false, "stopped", []]);
        for (const [member, tag] of [[one, "serve"], [other, "watch"]]) {
            expect([await member.row(tag), (await member.nextTurn()).blocked]).toEqual(["completed, exited", false]);
        }
    });
});

it("a stop of the sandbox does not touch a writer outside the pod, and its lock stays", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, catalog, pass, checkouts }) => {
        const one = await session("chk:a");
        await one.command("look", "leader_exit", null, { executionClass: "read" });
        const { leaseEpoch, ...member } = await one.member();
        await catalog.reserveCheckoutWriterLeases({ ...member, checkoutRefs: ["chk:a"], role: "control", holderId: "portal|save-1", callId: "save-1" });
        await one.stopSandbox();
        await pass();
        expect([await one.state(), await checkouts()]).toEqual(["stopped", ["chk:a active"]]);
    });
});

it.each(["a person", "the end of its session"])("%s also stops a sandbox that still starts", { timeout: 60_000 }, async by => {
    await withSessions({}, async ({ session, catalog, pass }) => {
        const one = await session();
        const { sandboxId, lifetimeId } = await one.member();
        const { member, binding } = await catalog.beginToolsSandboxAcquire({ sessionId: one.id, lifetimeId, role: "agent", ownerId: "starts" });
        expect(await one.state()).toBe("starting");
        if (by === "a person") await one.stopSandbox();
        else { await one.end("completed"); await pass(); }
        await expect(catalog.completeToolsSandboxAcquire({ sandboxId, sessionId: one.id, lifetimeId, role: "agent", leaseEpoch: member.leaseEpoch, allocationId: binding.allocationId, startId: "s1", workspaceRevision: "w1" })).rejects.toThrow();
        await pass();
        expect(await one.state()).toBe("stopped");
        if (by !== "a person") return await expect(one.command("after")).rejects.toMatchObject({ code: "SANDBOX_DETACHED" });
        await one.command("after");
        expect(await one.state()).toBe("running");
    });
});

it("Shared: when the command of a deleted session cannot be ended, a stop of the sandbox frees its clone", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, catalog, pod, alive, pass, checkouts }) => {
        const [gone, other] = [await session("chk:a"), await session("chk:a")];
        await gone.command("hang");
        pod.membersStay = true;
        await catalog.softDeleteSession(gone.id);
        await pass(1);
        expect([await alive("hang"), await other.state(), await checkouts()]).toEqual([true, "running", ["chk:a job_running"]]);
        await other.stopSandbox();
        await pass(1);
        expect([await alive("hang"), await other.state(), await checkouts()]).toEqual([false, "stopped", []]);
        await other.command("write");
        expect(await checkouts()).toEqual(["chk:a job_running"]);
    });
});

it("Shared: a stop of the sandbox names and ends the write of a deleted session that cannot be ended, and nobody confirms", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, processes, catalog, pod, pass, checkouts }) => {
        const [gone, other] = [await session("chk:a"), await session("chk:a")];
        gone.command("hang", "block").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("hang")).toBe(true), soon);
        gone.worker.dead = true;
        pod.membersStay = true;
        await catalog.softDeleteSession(gone.id);
        await pass(1);
        expect(await checkouts()).toEqual(["chk:a active"]);
        expect((await other.stopSandbox()).endedCalls).toEqual([{ callId: "hang", sessionId: gone.id, toolName: "spawn_tree" }]);
        await pass(1);
        await pass();
        expect([await other.state(), await gone.row("hang"), await checkouts()]).toEqual(["stopped", "failed, exited", []]);
        await other.command("write");
        // What ended before is not named again.
        expect((await other.stopSandbox()).endedCalls).toEqual([{ callId: "write", sessionId: other.id, toolName: "spawn_tree" }]);
    });
});

it.each([["it ends", true], ["its time is over", false]])("Shared: a save outside the pod keeps the lock of its deleted session until %s", { timeout: 60_000 }, async (_name, ends) => {
    await withSessions({ shared: true }, async ({ session, catalog, query, pass, checkouts }) => {
        const [gone, other] = [await session("chk:a"), await session("chk:a")];
        await gone.command("look", "leader_exit", null, { executionClass: "read" });
        const { leaseEpoch, ...member } = await gone.member();
        const save = { ...member, checkoutRefs: ["chk:a"], role: "control", holderId: "portal-1|save-1", callId: "save-1" };
        await catalog.reserveCheckoutWriterLeases(save);
        await other.stopSandbox();
        await catalog.softDeleteSession(gone.id);
        await pass();
        await pass(2);
        expect([await other.state(), await checkouts()]).toEqual(["stopped", ["chk:a active"]]);
        await expect(other.command("early")).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
        if (ends) await catalog.releaseCheckoutWriterLeasesForCall({ ...save, proof: "portal_write_finished" });
        else await query("UPDATE $S.checkout_writer_leases SET updated_at = now() - interval '10 minutes'");
        await pass(2);
        expect(await checkouts()).toEqual([]);
        expect(await query("SELECT membership_state FROM $S.session_sandbox_bindings WHERE session_id = $1", [gone.id])).toEqual([{ membership_state: "revoked" }]);
        await other.command("later");
    });
});

it("a pod gets its turn, however many members hang", { timeout: 120_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, catalog, pod, pass }) => {
        const other = await session();
        pod.membersStay = true;
        for (let i = 0; i < 20; i += 1) {
            const gone = await session();
            await gone.command(`hang-${i}`);
            await catalog.softDeleteSession(gone.id);
        }
        for (let i = 0; i < 3; i += 1) await pass(1);
        await other.stopSandbox();
        for (let i = 0; i < 2; i += 1) await pass(1);
        expect(await other.state()).toBe("stopped");
    });
});

it("Shared: a command that a read of the ended member started ends too", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, alive, pass }) => {
        const [one, other] = [await session(), await session()];
        await one.command("look", "leader_exit", null, { executionClass: "read" });
        await other.command("look-too", "leader_exit", null, { executionClass: "read" });
        await one.end("completed");
        await pass();
        expect([await alive("look"), await one.row("look"), await alive("look-too"), await other.row("look-too")]).toEqual([false, "completed, exited", true, "completed, running"]);
    });
});

it("Shared: a write that nobody could end at a Stop, because the sandbox was away, ends in the pass once it is back, and its checkout is free", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, processes, catalog, pod, alive, pass, checkouts }) => {
        const [one, other] = [await session("chk:a"), await session("chk:a")];
        one.command("write", "block", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        pod.silent = true;
        const { sandboxId, lifetimeId } = await one.member();
        await catalog.markManagedToolCallCancelRequested({ sandboxId, lifetimeId, role: "agent", callId: "write" });
        await one.end("idle");
        await pass();
        expect(await one.row("write")).toBe("pending, running");
        await pass(11);
        // Nobody waits any more, so its row closes some time later. The lock stays until its end is proven.
        expect([await alive("write"), await one.row("write"), await checkouts()]).toEqual([true, "cancelled, unknown", ["chk:a job_running"]]);
        pod.silent = false;
        await pass(12);
        expect([await alive("write"), await one.row("write"), await checkouts()]).toEqual([false, "completed, exited", []]);
        // Whoever closes the row tells the portal, and its result comes once.
        await pass(13);
        expect((await catalog.getSessionEvents(one.id)).filter((e) => e.eventType === "tool.execution_complete").map((e) => e.data)).toMatchObject([{ toolCallId: "write", toolName: "spawn_tree", status: "cancelled", error: CALL_MAY_STILL_RUN }, { toolCallId: "write", status: "completed" }]);
        await other.command("later");
    });
});

it.each([["nobody stopped", false, "idle"], ["was ordered to end while a turn of its session runs", true, "running"]])("the pass leaves an open write alone that %s", { timeout: 60_000 }, async (_name, marked, state) => {
    await withSessions({}, async ({ session, processes, catalog, alive, pass }) => {
        const one = await session();
        one.command("write", "block").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        const { sandboxId, lifetimeId } = await one.member();
        if (marked) await catalog.markManagedToolCallCancelRequested({ sandboxId, lifetimeId, role: "agent", callId: "write" });
        await one.end(state);
        if (state === "running") await catalog.turnStart(one.id, 1, [], undefined, undefined, true);
        await pass(24 * 60);
        expect([await alive("write"), await one.row("write")]).toEqual([true, "pending, running"]);
    });
});

it("a turn waits only for the calls of its own name, and not for one whose end was ordered", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, pod }) => {
        const one = await session();
        for (const [tag, turnId] of [["own", "0.2"], ["other", "0.1"]]) {
            one.command(tag, "block", turnId).catch(() => {});
            await vi.waitFor(async () => expect(await processes.observeJobStarted(tag)).toBe(true), soon);
        }
        one.worker.dead = true;
        let answer;
        let over = false;
        // The command does not end when somebody orders it.
        let cancels = 0;
        const acquire = processes.acquire.bind(processes);
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, cancel: async () => { cancels += 1; } } };
        };
        const starts = one.nextTurn(() => over, "0.2").then(found => { answer = found; });
        await new Promise(resolve => { setTimeout(resolve, 3_000); });
        expect([answer, cancels]).toEqual([undefined, 0]);
        const { sandboxId, lifetimeId } = await one.member();
        await one.otherWorker()._journal.markCancelRequested({ sandboxId, lifetimeId, role: "agent", callId: "own" });
        // The turn that waits already sees the order, and goes on. The next one sends it once more.
        await vi.waitFor(() => expect(answer).toMatchObject({ blocked: false, resolved: [], runningCalls: [{ callId: "own" }, { callId: "other" }] }), soon);
        over = true;
        await starts;
        expect(await one.nextTurn(() => false, "0.2")).toMatchObject({ blocked: false, resolved: [], runningCalls: [{ callId: "own" }, { callId: "other" }] });
        expect([pod.silent, await one.row("own"), cancels]).toEqual([false, "pending, running", 1]);
    });
});

it("a turn that is given up for good orders the end of its commands, and the pass ends them", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog, alive, pass, checkouts }) => {
        const one = await session("chk:a");
        one.command("write", "block", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        await catalog.updateSession(one.id, { state: "error" });
        await pass(1);
        expect([await alive("write"), await one.row("write")]).toEqual([true, "pending, running"]);
        // Without the name of the turn, this write ends no command: it could come late, and hit a newer turn.
        await catalog.updateSession(one.id, { state: "error", lastError: "gave up", closeControls: true });
        await pass(1);
        expect([await alive("write"), await one.row("write")]).toEqual([true, "pending, running"]);
        await catalog.updateSession(one.id, { state: "error", lastError: "gave up", closeControls: true, endedTurn: { name: "0.1", number: "0.1" } });
        await pass(1);
        expect([await alive("write"), await one.row("write"), await checkouts(), await one.ends()]).toEqual([false, "completed, exited", [], [["write", "a result"]]]);
    });
});

it.each([["whose end was ordered", "write"], ["that the program does not know any more", "serve"]])("the idle stop ends a pod with only a command %s", { timeout: 60_000 }, async (_what, tag) => {
    await withSessions({}, async ({ session, processes, catalog, query, pod, pass, idleStop, checkouts }) => {
        const one = await session("chk:a");
        if (tag === "write") {
            await catalog.turnStart(one.id, 1, [], undefined, undefined, true);
            one.command(tag, "block", "0.1").catch(() => {});
            await vi.waitFor(async () => expect(await processes.observeJobStarted(tag)).toBe(true), soon);
            one.worker.dead = true;
            expect(await idleStop(one)).toBe("running");
            pod.cancelFails = true;
            await query("UPDATE $S.managed_tool_calls SET cancel_requested_at = now()");
        } else {
            await one.command(tag);
            expect(await idleStop(one)).toBe("running");
            await processes.simulateChannelRestart((await one.box()).allocationId);
            await pass(1);
            expect(await one.row(tag)).toBe("completed, unknown");
        }
        expect([await idleStop(one), await checkouts()]).toEqual(["stopped", []]);
    });
});

it("a person restarts the sandbox while a turn runs: the call is cut, the agent reads it, and its next command runs in the new pod", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, alive, pass, checkouts }) => {
        const one = await session("chk:a");
        // The answer is lost with the pod.
        one.worker.losesReply = true;
        const call = one.command("write", "block", "0.1").catch(error => error.message);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.losesReply = false;
        const before = (await one.box()).allocationId;
        await one.stopSandbox();
        await pass();
        expect(await call).toBe(CALL_WAS_CUT);
        expect([await alive("write"), await one.row("write"), await one.ends(), await one.state()]).toEqual([false, "failed, exited", [["write", CALL_WAS_CUT]], "stopped"]);
        await one.command("next", "leader_exit", "0.1");
        expect([(await one.box()).allocationId === before, await alive("next"), await one.row("next"), await checkouts()]).toEqual([false, true, "completed, running", ["chk:a job_running"]]);
    });
});

it("a lost pod only stops: the call that hears it waits for the release. When it does not come, it closes its own row, and only the release proves the end of the others", { timeout: 60_000 }, async () => {
    await withSessions({ limits: { acquireStoppingMaxWaitMs: 1_500 } }, async ({ session, processes, catalog, pod, pass, checkouts }) => {
        const [one, other] = [await session("chk:a"), await session("chk:a")];
        await one.command("serve", "leader_exit", "0.1");
        const { sandboxId } = await one.member();
        pod.staysThere = true;
        const acquire = processes.acquire.bind(processes);
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, invoke: async () => { throw new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "The pod is lost." }); } } };
        };
        await catalog.updateSession(one.id, { state: "running" });
        one.dispatcher.invalidateSession(one.id);
        const write = one.command("write", "block", "0.1").catch(error => error);
        await vi.waitFor(async () => expect(await one.state()).toBe("stopping"), soon);
        await new Promise(done => setTimeout(done, 500));
        expect(await one.row("write")).toMatch(/^pending/);
        expect(await write).toMatchObject({ code: "ALLOCATION_LOST", message: CALL_MAY_STILL_RUN });
        expect([await one.state(), await one.row("write"), await one.row("serve"), await checkouts()]).toEqual(["stopping", "failed, unknown", "completed, running", ["chk:a job_running"]]);
        await expect(other.command("write")).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
        pod.staysThere = false;
        await pass(1);
        expect([await one.state(), await one.row("write"), await one.row("serve"), await checkouts()]).toEqual(["stopped", "failed, exited", "completed, exited", []]);
        expect((await catalog.getToolsSandbox(sandboxId)).computeState).toBe("stopped");
    });
});

it("the lock of a write outside the pod ends by itself when it is older than a write can take, counted from its last look: for the next write, and for the idle stop", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, catalog, query, idleStop, checkouts }) => {
        const one = await session("chk:a");
        await one.command("look", "leader_exit", null, { executionClass: "read" });
        const { leaseEpoch, ...member } = await one.member();
        const holder = callId => ({ ...member, role: "control", holderId: `portal|${callId}`, callId });
        const save = callId => catalog.reserveCheckoutWriterLeases({ ...holder(callId), checkoutRefs: ["chk:a"] });
        const look = callId => createCmsCheckoutWriterLeaseStore(catalog).transition({ checkoutRefs: ["chk:a"], holder: holder(callId), state: "active" });
        const lockIsFrom = age => query("UPDATE $S.checkout_writer_leases SET updated_at = now() - $1::interval", [age]);
        const busy = { code: "WORKSPACE_BUSY", message: expect.stringContaining("An earlier save in this folder still runs.") };
        await save("save-1");
        await expect(save("save-2")).rejects.toMatchObject(busy);
        // A file operation waits for its turn and runs for 40 seconds at most.
        await lockIsFrom("40 seconds");
        await expect(save("save-2")).rejects.toMatchObject(busy);
        // The look makes the lock young again.
        expect(await look("save-1")).toEqual({ updated: 1 });
        expect((await query("SELECT now() - updated_at < interval '5 seconds' AS young FROM $S.checkout_writer_leases"))[0].young).toBe(true);
        // A lock that is over never comes back, also when nobody took the folder.
        await lockIsFrom("50 seconds");
        expect(await look("save-1")).toEqual({ updated: 0 });
        await save("save-2");
        expect(await look("save-1")).toEqual({ updated: 0 });
        await lockIsFrom("1 hour");
        await one.command("write");
        expect(await checkouts()).toEqual(["chk:a job_running"]);
        await one.dispatcher.endCalls({ ...one.target, which: () => true });
        await save("save-3");
        expect(await idleStop(one)).toBe("running");
        await lockIsFrom("50 seconds");
        expect(await idleStop(one)).toBe("stopped");
    });
});

it("Shared: a session leaves while a slow save of it runs, and behind it the save writes nothing", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, catalog, query }) => {
        const [gone, other] = [await session("chk:a"), await session("chk:a")];
        const { leaseEpoch, ...member } = await gone.member();
        const { sandboxId, ownerId } = await gone.box();
        const leave = async () => catalog.detachToolsSandboxSession({ sandboxId, sessionId: gone.id, ownerId, expectedVersion: (await gone.box()).version });
        const writes = async () => (await catalog.listToolsSandboxMembers(sandboxId)).find(({ sessionId }) => sessionId === gone.id)?.hasWriterLease;
        const written = [];
        const save = withCheckoutWriterReservation({
            store: catalog.asCheckoutWriterLeaseStore(), workspace: gone.target.workspace, operation: { kind: "portal_file_write", folder: "work" },
            holder: { ...member, role: "control", callId: "art:slow" }, localFileOp: true,
            run: async ({ assertLeaseStillHeld }) => {
                await expect(leave()).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
                expect(await writes()).toBe(true);
                // Its temporary file needs longer than the lock is good for.
                await query("UPDATE $S.checkout_writer_leases SET updated_at = now() - interval '46 seconds'");
                expect(await writes()).toBe(false);
                await leave();
                await assertLeaseStillHeld();
                written.push("report.csv");
            },
        });
        await expect(save).rejects.toMatchObject({ code: "WORKSPACE_BUSY", message: "The file was not written: the save took too long. Try again." });
        expect(written).toEqual([]);
        await other.command("write");
    });
});

it("the time of a lock begins when it is given, not when somebody began to wait for it", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, catalog, query }) => {
        const one = await session("chk:a");
        const { leaseEpoch, ...member } = await one.member();
        const holder = { ...member, role: "control", holderId: "portal|save-1", callId: "save-1" };
        const store = createCmsCheckoutWriterLeaseStore(catalog);
        const waits = async () => (await query("SELECT extract(epoch FROM updated_at - acquired_at) AS seconds FROM $S.checkout_writer_leases")).map(({ seconds }) => Number(seconds));
        let asked;
        await catalog.withTransaction(async client => {
            await client.query(`SELECT 1 FROM "${catalog.sql.schema}".tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`, [member.sandboxId]);
            asked = store.reserve({ checkoutRefs: ["chk:a"], holder });
            await new Promise(done => setTimeout(done, 1_500));
        });
        expect((await asked).ok).toBe(true);
        expect((await waits())[0]).toBeGreaterThan(1);
    });
});

it("a cut command whose process may still write says so, and each turn names it until its end is proven", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, pass, checkouts }) => {
        const one = await session("chk:a");
        one.command("write", "block", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        await processes.simulateChannelRestart((await one.box()).allocationId);
        // The program in the pod started again and does not know the command, and its old process still runs.
        const named = { blocked: false, runningCalls: [{ callId: "write", status: "failed", jobTreeState: "unknown" }] };
        expect(await one.nextTurn()).toMatchObject({ ...named, resolved: [{ callId: "write", error: CALL_MAY_STILL_RUN, wasCut: true }] });
        expect(await one.nextTurn()).toMatchObject({ ...named, resolved: [] });
        expect(await checkouts()).toEqual(["chk:a job_running"]);
        // Its end is proven later. The portal keeps the words that it has.
        await one.stopSandbox();
        await pass();
        expect(await one.nextTurn()).toMatchObject({ blocked: false, resolved: [], runningCalls: [] });
        expect([await one.row("write"), await checkouts(), await one.ends()]).toEqual(["failed, exited", [], [["write", CALL_MAY_STILL_RUN]]]);
    });
});

it("the start of a turn asks about a cut command too, and its proven end frees the checkout", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, checkouts }) => {
        const one = await session("chk:a");
        one.command("write", "block", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        await one.cut("write");
        expect(await checkouts()).toEqual(["chk:a job_running"]);
        const acquire = processes.acquire.bind(processes);
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, lookup: async () => ({ status: "unknown", jobTreeState: "exited" }) } };
        };
        expect(await one.nextTurn()).toMatchObject({ blocked: false, resolved: [], runningCalls: [] });
        expect([await one.row("write"), await checkouts()]).toEqual(["failed, exited", []]);
    });
});

it("a run that ends without an order ends no command: it runs to its end, and the next attempt of the turn gets the result", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, alive, query }) => {
        const one = await session();
        one.worker.cutsTurns = true;
        const call = one.command("write", "block", "0.2").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.abort("0.2");
        await call;
        expect([await alive("write"), await one.row("write"), await query("SELECT cancel_requested_at FROM $S.managed_tool_calls")]).toEqual([true, "pending, running", [{ cancel_requested_at: null }]]);
        const starts = one.nextTurn(() => false, "0.2");
        const group = await processes.observeJobPgidForTest("write");
        setTimeout(() => process.kill(-group, "SIGTERM"), 4_000);
        expect(await starts).toMatchObject({ blocked: false, resolved: [{ callId: "write", status: "completed" }], runningCalls: [] });
    });
});

it("a call closes its own row only while nobody ordered its end", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog }) => {
        const one = await session();
        one.command("write", "block", "0.2").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        const { sandboxId, lifetimeId } = await one.member();
        const key = { sandboxId, lifetimeId, role: "agent", callId: "write" };
        const close = toldByCaller => catalog.completeManagedToolCall({ ...key, executionClass: "write", status: "completed", jobTreeState: "exited", outcome: { result: "done" }, toldByCaller });
        await catalog.markManagedToolCallCancelRequested(key);
        expect([await close(true), await one.row("write")]).toEqual([null, "pending, running"]);
        expect([(await close(false)).status, await one.ends()]).toEqual(["completed", [["write", "a result"]]]);
    });
});

it("a refusal before the start is an answer: the call returns only when that stands in its row, also after a database error", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog, checkouts }) => {
        const one = await session("chk:a");
        const acquire = processes.acquire.bind(processes);
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, invoke: async () => { throw new ToolsSandboxProviderError({ code: "START_CHANGED", retryable: false, message: "The program started again." }); } } };
        };
        const { completeManagedToolCall } = catalog;
        catalog.completeManagedToolCall = async () => {
            catalog.completeManagedToolCall = completeManagedToolCall;
            throw new Error("Connection terminated unexpectedly");
        };
        const error = await one.command("write", "leader_exit", "0.2").catch(refused => refused);
        expect(error).toMatchObject({ code: "START_CHANGED", retryable: true, message: expect.stringContaining(CALL_DID_NOT_START) });
        expect([await one.row("write"), await checkouts()]).toEqual(["failed, exited", []]);
    });
});

it("a lock without a call row belongs to its write, whatever pod it names", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, catalog, query, pass, checkouts }) => {
        const one = await session("chk:a");
        await one.command("look", "leader_exit", null, { executionClass: "read" });
        const { leaseEpoch, ...member } = await one.member();
        await catalog.reserveCheckoutWriterLeases({ ...member, allocationId: (await one.box()).allocationId, checkoutRefs: ["chk:a"], role: "control", holderId: "worker|art-1", callId: "art-1" });
        await expect(one.command("write")).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
        await one.stopSandbox();
        await pass(1);
        expect([await one.state(), await checkouts()]).toEqual(["stopped", ["chk:a active"]]);
    });
});

it("a finished command ends the wait of the idle stop, also while another command does not end after its Stop", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, query, pod, pass }) => {
        const one = await session();
        await one.command("serve");
        one.command("write", "block", "0.1").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        pod.cancelFails = true;
        await query("UPDATE $S.managed_tool_calls SET cancel_requested_at = now() WHERE call_id = 'write'");
        await one.end("idle");
        const acquire = processes.acquire.bind(processes);
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, lookup: async (ref, ...rest) => (ref.callId === "serve" ? { status: "unknown", jobTreeState: "exited" } : await handle.sandbox.lookup(ref, ...rest)) } };
        };
        await pass(1);
        expect([await one.row("serve"), await one.row("write")]).toEqual(["completed, exited", "pending, running"]);
    });
});

it("a command that does not end after the end of its turn has one end: the call and the portal read that it may still run", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog, pass, checkouts }) => {
        const one = await session("chk:a");
        const acquire = processes.acquire.bind(processes);
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, cancel: async () => {}, invoke: async (call, signal) => {
                handle.sandbox.invoke(call, new AbortController().signal).catch(() => {});
                return await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("invoke aborted"))));
            } } };
        };
        await catalog.updateSession(one.id, { state: "running" });
        const call = one.command("write", "block", "0.7").catch(error => error.message);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.abort("0.7");
        await one.stop("0.7");
        expect(await call).toBe(CALL_MAY_STILL_RUN);
        // The Stop and the call wait equally long, and either of them closes the row: with the tree that the Stop saw, or without one.
        expect([await one.row("write"), await checkouts(), await one.ends()]).toEqual([expect.stringMatching(/^cancelled, (running|unknown)$/), ["chk:a job_running"], [["write", CALL_MAY_STILL_RUN]]]);
        // Its end is proven with the pod. The words stay.
        await one.stopSandbox();
        await pass(1);
        expect([await one.row("write"), await checkouts(), await one.ends()]).toEqual(["cancelled, exited", [], [["write", CALL_MAY_STILL_RUN]]]);
    });
});

it("the end that the store tells names its session, so the chat finds the card of the command", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog }) => {
        const one = await session();
        one.command("write", "block", "0.7").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        await one.cut("write");
        const ends = (await catalog.getSessionEvents(one.id)).filter(e => e.eventType === "tool.execution_complete");
        expect(ends.map(({ data }) => [data.toolCallId, data.durableSessionId])).toEqual([["write", one.id]]);
    });
});

it.each([["at once, whoever ordered it", true], ["10 minutes after the order, the pass, when the one who ordered it died", false]])("a command that cannot be ended has its end in the portal: %s closes its row", { timeout: 60_000 }, async (_name, lives) => {
    await withSessions({}, async ({ session, processes, catalog, pod, pass, checkouts }) => {
        const one = await session("chk:a");
        const acquire = processes.acquire.bind(processes);
        let hangs = true;
        processes.acquire = async request => {
            const handle = await acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, cancel: async (...args) => { if (!hangs) await handle.sandbox.cancel(...args); } } };
        };
        one.command("write", "block", "0.7").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        if (lives) expect(await one.dispatcher.endCalls({ ...one.target, which: call => call.turnId === "0.7" })).toMatchObject({ left: ["write"] });
        else {
            const { sandboxId, lifetimeId } = await one.member();
            await catalog.markManagedToolCallCancelRequested({ sandboxId, lifetimeId, role: "agent", callId: "write" });
            await one.end("idle");
            await pass(1);
            expect([await one.row("write"), await one.ends()]).toEqual(["pending, running", []]);
            await pass(11);
        }
        const ends = [["write", CALL_MAY_STILL_RUN]];
        expect([await one.row("write"), await checkouts(), await one.ends()]).toEqual(["cancelled, running", ["chk:a job_running"], ends]);
        expect(await one.nextTurn()).toMatchObject({ blocked: false, runningCalls: [{ callId: "write" }] });
        // The pass still ends it. Now the result comes, and both have it.
        hangs = false;
        await pass(1);
        expect([pod.silent, await one.row("write"), await checkouts(), await one.ends()]).toEqual([false, "completed, exited", [], [...ends, ["write", "a result"]]]);
    });
});

it.each([
    // [how the turn ended, the call that it left open, its background command, the one of the turn before]
    ["completed", true, false], ["wait", true, false], ["stopped", true, true], ["error", false, false],
])("the write that ends a turn for good orders the end of its commands: %s", { timeout: 60_000 }, async (resultType, open, background) => {
    await withSessions({}, async ({ session, processes, catalog, query }) => {
        const one = await session();
        await one.command("before", "leader_exit", "0.6");
        await one.command("serve", "leader_exit", "0.7");
        one.command("write", "block", "0.7").catch(() => {});
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        one.worker.dead = true;
        const now = new Date();
        const write = extra => catalog.completeTurnWriteback({ sessionId: one.id, agentId: null, model: null, reasoningEffort: null, turnIndex: 7, startedAt: now, endedAt: now, durationMs: 0, tokensInput: 0, tokensOutput: 0,
            tokensCacheRead: 0, tokensCacheWrite: 0, toolCalls: 0, toolErrors: 0, resultType, errorMessage: null, workerNodeId: null, state: "idle", lastActiveAt: now, lastError: null, waitReason: null, currentIteration: 7, sandboxTurnId: "0.7", ...extra });
        const marks = async () => Object.fromEntries((await query("SELECT call_id, cancel_requested_at IS NOT NULL AS marked FROM $S.managed_tool_calls")).map(row => [row.call_id, row.marked]));
        await catalog.turnStart(one.id, 7, [], "w", "second", true);
        // An attempt that lost its lock ends nothing of the attempt that runs now.
        await write({ attemptId: "first" });
        expect(await marks()).toEqual({ before: false, serve: false, write: false });
        await write({ attemptId: "second" });
        expect(await marks()).toEqual({ before: false, serve: background, write: open });
        expect((await catalog.getSession(one.id)).state).toBe("idle");
    });
});

/** Commands that still wait: one of an old turn that nobody ended, and one of the turn (or attempt) that runs now on another Worker. */
async function withLateEnd({ turn, name }, run) {
    await withSessions({}, async ({ session, processes, catalog, query }) => {
        const one = await session();
        const [older, living] = ["t:0.5:older", `t:0.${turn}:living`];
        await catalog.turnStart(one.id, 7, [], "w1", "first", true);
        one.command(older, "block", "old-name").catch(() => {});
        await catalog.turnStart(one.id, turn, [], "w2", "second", true);
        one.command(living, "block", name).catch(() => {});
        for (const tag of [older, living]) await vi.waitFor(async () => expect(await processes.observeJobStarted(tag)).toBe(true), soon);
        one.worker.dead = true;
        const marked = async () => (await query("SELECT call_id FROM $S.managed_tool_calls WHERE cancel_requested_at IS NOT NULL ORDER BY 1")).map((row) => row.call_id);
        await run({ one, catalog, marked, older, living });
    });
}

it.each([["the same turn", 7, "name-7"], ["the next turn", 8, "name-8"]])("a Worker that lost its turn wakes up and writes the end of it: the commands of %s on the other Worker go on", { timeout: 60_000 }, async (_what, turn, name) => {
    await withLateEnd({ turn, name }, async ({ one, catalog, marked, older, living }) => {
        const end = (attemptId, at) => catalog.turnEnd(one.id, at, 0, "other", [], { sandboxTurnId: at === turn ? name : "name-7", sandboxTurnNumber: `0.${at}`, attemptId });
        await end("first", 7);
        expect(await marked()).toEqual([]);
        // The Worker that has the turn ends its own command, and the old one that nobody waits for.
        await end("second", turn);
        expect(await marked()).toEqual([older, living]);
    });
});

it.each([["the next turn, with the same number", 7], ["the next turn, with a higher number", 8]])("a turn is given up, and the write comes late: it ends older commands, and none of %s", { timeout: 60_000 }, async (_what, turn) => {
    await withLateEnd({ turn, name: "next-name" }, async ({ one, catalog, marked, older, living }) => {
        const giveUp = (name, number) => catalog.updateSession(one.id, { state: "error", closeControls: true, endedTurn: { name, number } });
        await giveUp("name-7", "0.7");
        expect(await marked()).toEqual([older]);
        await giveUp("next-name", `0.${turn}`);
        expect(await marked()).toEqual([older, living]);
    });
});

it("the end of a turn that an earlier attempt saved ends its commands, and none of a turn that came after it", { timeout: 60_000 }, async () => {
    await withLateEnd({ turn: 7, name: "next-name" }, async ({ one, catalog, marked, older, living }) => {
        // This attempt found the saved result, so it never started the turn.
        const end = (name) => catalog.turnEnd(one.id, 7, 0, "other", [], { sandboxTurnId: name, sandboxTurnNumber: "0.7" });
        await end("name-7");
        expect(await marked()).toEqual([older]);
        await end("next-name");
        expect(await marked()).toEqual([older, living]);
    });
});

it("a Stop that comes after the last answer of a turn ends its commands too, also when the turn failed", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, catalog, pass, alive, query }) => {
        const one = await session();
        await one.command("before", "leader_exit", "0.6");
        await one.command("serve", "leader_exit", "0.7");
        await catalog.turnStart(one.id, 7, [], "w", "only", true);
        await one.end("idle");
        expect((await catalog.turnEnd(one.id, 7, 0, "error", [], { sandboxTurnId: "0.7" })).stopped).toBe(false);
        expect(await query("SELECT count(*)::int AS marked FROM $S.managed_tool_calls WHERE cancel_requested_at IS NOT NULL")).toEqual([{ marked: 0 }]);
        await catalog.turnStart(one.id, 8, [], "w", "next", true);
        await one.command("later", "leader_exit", "0.8");
        await catalog.turnControlAdd(one.id, "stop", "", "stop-1", null);
        expect((await catalog.turnEnd(one.id, 8, 0, "error", [], { sandboxTurnId: "0.8" })).stopped).toBe(true);
        await pass(1);
        expect([await alive("before"), await alive("serve"), await alive("later")]).toEqual([true, true, false]);
    });
});

it("a turn does not wait for a channel that gives no answer: after its time the look at an earlier command has none", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes }) => {
        const one = await session();
        await one.command("serve", "leader_exit", "0.6");
        const next = one.otherWorker();
        next._lookTimeoutMs = 300;
        processes.acquire = () => new Promise(() => {});
        expect(await next.reconcileOutstandingCalls({ ...one.target, role: "agent", turnId: "0.7", giveUp: () => false })).toMatchObject({ blocked: false, resolved: [] });
        expect(await one.row("serve")).toBe("completed, running");
    });
});

it.each([["a Stop", session => session.requestStop("enough"), true], ["the end of a turn that does not end by itself", session => session.forceSettleTurn("enough"), true],
    ["the report of a step", session => session.decideWorkflowVisit(), true], ["a cut", session => session.abort(), false]])("who aborts the commands of a turn says if it is an order: %s", (_name, act, order) => {
    const stop = new AbortController();
    const commands = new AbortController();
    stop.signal.addEventListener("abort", () => commands.abort(stop.signal.reason));
    act(Object.assign(Object.create(ManagedSession.prototype), { config: {}, copilotSession: { abort() {} }, activeTurn: { turnIndex: 0 }, activeTurnState: { stop, commands }, runInterrupt: null }));
    expect([commands.signal.aborted, commands.signal.reason.name, ordersEnd(AbortSignal.any([commands.signal]))]).toEqual([true, "AbortError", order]);
});

it("only the attempt that runs the turn starts commands: an old one is refused, also when the turn has ended since", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, catalog, query, processes }) => {
        const one = await session();
        await catalog.turnStart(one.id, 7, [], "w1", "first", true);
        await one.command("early", "leader_exit", "0.7", { turnAttempt: "first" });
        await catalog.turnStart(one.id, 7, [], "w2", "second", true);
        // A state that ends the turn does not change who may start commands.
        await one.end("idle");
        await expect(one.command("late", "leader_exit", "0.7", { turnAttempt: "first" })).rejects.toMatchObject({ code: "STALE_EPOCH" });
        expect([await query("SELECT call_id FROM $S.managed_tool_calls"), await processes.observeJobStarted("late")]).toEqual([[{ call_id: "early" }], false]);
        await one.command("next", "leader_exit", "0.7", { turnAttempt: "second" });
        await one.command("tool-of-a-script");
    });
});

it.each([["a cut", new DOMException("The turn was cut.", "AbortError")], ["a Stop", new EndCommands("Stopped.")]])("a call whose turn is over before it is sent is never sent, and its row says so: %s", { timeout: 60_000 }, async (_name, reason) => {
    await withSessions({}, async ({ session, catalog, query, processes }) => {
        const one = await session();
        const turn = new AbortController();
        const record = catalog.recordManagedToolCallAndReserveWriters.bind(catalog);
        catalog.recordManagedToolCallAndReserveWriters = async input => {
            const recorded = await record(input);
            turn.abort(reason);
            return recorded;
        };
        await expect(one.command("late", "leader_exit", "0.7", { signal: turn.signal })).rejects.toThrow(CALL_DID_NOT_START);
        expect(await processes.observeJobStarted("late")).toBe(false);
        expect(await query("SELECT status, job_tree_state, outcome->>'end' AS ended, cancel_requested_at FROM $S.managed_tool_calls"))
            .toEqual([{ status: "failed", job_tree_state: "exited", ended: "neverStarted", cancel_requested_at: null }]);
        expect(await catalog.listCheckoutWriterLeases({})).toEqual([]);
    });
});

it.each([["dedicated", "turn-7"], ["null", undefined], ["that nobody could read", "turn-7"]])("the end of a turn names it in the sandbox from its input: a session of the kind %s", async (toolsSandboxKind, sandboxTurnId) => {
    const extras = {
        getSession: vi.fn(async sessionId => {
            if (toolsSandboxKind === "that nobody could read") throw new Error("The read failed.");
            return { sessionId, toolsSandboxKind };
        }),
        turnStart: vi.fn(async () => ({ controls: [], stopped: false })),
        completeTurnWriteback: vi.fn(async () => true),
        turnEnd: vi.fn(async () => ({ stopped: false, late: [], replaced: [] })),
    };
    const h = makeRunTurnHarness({ catalogExtras: extras, managerExtras: { currentGeneration: () => 9, markTurnCut: vi.fn(), clearTurnCut: vi.fn() } });
    await h.runTurn("s", { turnIndex: 5, turnName: "turn-7" }, "runTurnV4");
    expect(extras.completeTurnWriteback.mock.calls[0][0].sandboxTurnId).toBe(sandboxTurnId);
    const end = extras.turnEnd.mock.calls[0][5];
    expect(end?.sandboxTurnId).toBe(sandboxTurnId);
    // It says which attempt it is, so it ends nothing of a newer one.
    expect([end?.sandboxTurnNumber, end?.attemptId]).toEqual(sandboxTurnId ? ["0.5", extras.turnStart.mock.calls[0][4]] : [undefined, undefined]);
}, 30_000);

/** The function makes the pod of this sandbox go away: its command ends with `error`, and from then on the provider says that the pod is lost. */
function podThatGoes(processes, error = ["ALLOCATION_LOST", false, "The pod is lost."]) {
    const acquire = processes.acquire.bind(processes);
    const lost = new Set();
    let broke;
    const breaks = new Promise(resolve => { broke = resolve; });
    const unlessLost = (allocationId, run) => async (...args) => {
        if (lost.has(allocationId)) throw new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "The pod is lost." });
        return await run(...args);
    };
    processes.acquire = async request => {
        const { allocationId } = request.binding;
        const handle = await unlessLost(allocationId, acquire)(request);
        return { ...handle, sandbox: { ...handle.sandbox, lookup: unlessLost(allocationId, handle.sandbox.lookup), cancel: unlessLost(allocationId, handle.sandbox.cancel),
            invoke: unlessLost(allocationId, (...args) => Promise.race([handle.sandbox.invoke(...args), breaks.then(() => {
                if (!lost.has(allocationId)) return new Promise(() => {});
                throw new ToolsSandboxProviderError({ code: error[0], retryable: error[1], message: error[2] });
            })])) } };
    };
    return allocationId => { lost.add(allocationId); broke(); };
}

it.each([["PROVIDER_UNAVAILABLE", true, "The connection broke."], ["ALLOCATION_LOST", false, "The pod is lost."]])("a person restarts the sandbox during a command: the command waits for the release of its pod, and says that it was cut (%s)", { timeout: 60_000 }, async (...error) => {
    await withSessions({}, async ({ session, processes, catalog, pod, pass, checkouts }) => {
        const one = await session("chk:a");
        const goes = podThatGoes(processes, error);
        await catalog.updateSession(one.id, { state: "running" });
        const write = one.command("write", "block", "0.1").catch(cause => cause);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        const { allocationId } = await one.box();
        await one.stopSandbox();
        goes(allocationId);
        await new Promise(done => setTimeout(done, 1_000));
        expect([await one.state(), await one.row("write"), await one.ends()]).toEqual(["stopping", expect.stringMatching(/^pending/), []]);
        await pass();
        expect((await write).message).toBe(CALL_WAS_CUT);
        expect([await one.state(), await one.row("write"), await one.ends(), await checkouts()]).toEqual(["stopped", "failed, exited", [["write", CALL_WAS_CUT]], []]);
    });
});

it("a Stop ends the wait for the release of a lost pod at once", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog, pod, pass }) => {
        const one = await session("chk:a");
        const goes = podThatGoes(processes);
        pod.staysThere = true;
        await catalog.updateSession(one.id, { state: "running" });
        const write = one.command("write", "block", "0.1").catch(error => error);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        goes((await one.box()).allocationId);
        await vi.waitFor(async () => expect(await one.state()).toBe("stopping"), soon);
        const stopped = Date.now();
        one.abort("0.1");
        // The look for the lost pod took a newer epoch, so the Stop finds no channel. The call has its own order.
        await one.stop("0.1").catch(error => expect(error.code).toBe("STALE_EPOCH"));
        expect((await write).message).toBe(CALL_MAY_STILL_RUN);
        expect(Date.now() - stopped, "not the 45 seconds").toBeLessThan(10_000);
        expect([await one.row("write"), await one.ends()]).toEqual(["cancelled, unknown", [["write", CALL_MAY_STILL_RUN]]]);
        pod.staysThere = false;
        await pass(1);
        expect([await one.state(), await one.row("write")]).toEqual(["stopped", "cancelled, exited"]);
    });
});

it("the Worker that hears first of a lost pod starts its release: the command was cut, and the next one waits for no Cleanup pass", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog, pod }) => {
        const one = await session("chk:a");
        const goes = podThatGoes(processes);
        pod.releasesAtOnce = true;
        await catalog.updateSession(one.id, { state: "running" });
        const write = one.command("write", "block", "0.1").catch(error => error);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        const { allocationId } = await one.box();
        goes(allocationId);
        expect((await write).message).toBe(CALL_WAS_CUT);
        await one.command("next", "leader_exit", "0.1");
        expect([(await one.box()).allocationId === allocationId, await one.row("write"), await one.row("next")]).toEqual([false, "failed, exited", "completed, running"]);
    });
});

it("a read on a lost pod does not wait for its release", { timeout: 60_000 }, async () => {
    await withSessions({}, async ({ session, processes, catalog, pod }) => {
        const one = await session("chk:a");
        const goes = podThatGoes(processes);
        pod.staysThere = true;
        await catalog.updateSession(one.id, { state: "running" });
        const read = one.command("read", "block", "0.1", { executionClass: "read" }).catch(error => error);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("read")).toBe(true), soon);
        const lost = Date.now();
        goes((await one.box()).allocationId);
        await read;
        expect(Date.now() - lost, "not the 45 seconds").toBeLessThan(10_000);
        expect(await one.row("read")).toMatch(/^failed/);
    });
});

it("the portal asks a last time after its time limit, and the pod is lost: the row closes at once, and the person reads that the command may still run", { timeout: 60_000 }, async () => {
    await withSessions({ limits: { acquireStoppingMaxWaitMs: 0 } }, async ({ session, processes, pod }) => {
        const one = await session("chk:a");
        processes.supportedToolsByRole.control = processes.supportedToolsByRole.agent;
        const goes = podThatGoes(processes, ["PROVIDER_UNAVAILABLE", true, "The connection broke."]);
        pod.staysThere = true;
        const limit = new AbortController();
        const restore = one.command("restore", "block", null, { role: "control", signal: limit.signal }).catch(error => error);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("restore")).toBe(true), soon);
        goes((await one.box()).allocationId);
        limit.abort();
        expect((await restore).message).toBe(CALL_MAY_STILL_RUN);
        expect([await one.row("restore"), await one.state()]).toEqual(["cancelled, unknown", "stopping"]);
    });
});

it("Shared: the Worker that starts the release of a lost pod takes the pod first, also when the removal of another member is due before it", { timeout: 60_000 }, async () => {
    await withSessions({ shared: true }, async ({ session, processes, catalog, pod }) => {
        const [gone, one] = [await session("chk:a"), await session("chk:b")];
        await gone.command("look", "leader_exit", null, { executionClass: "read" });
        const goes = podThatGoes(processes);
        pod.releasesAtOnce = true;
        await catalog.updateSession(one.id, { state: "running" });
        const write = one.command("write", "block", "0.1").catch(error => error);
        await vi.waitFor(async () => expect(await processes.observeJobStarted("write")).toBe(true), soon);
        const { sandboxId, ownerId, version } = await gone.box();
        await catalog.detachToolsSandboxSession({ sandboxId, sessionId: gone.id, ownerId, expectedVersion: version });
        goes((await one.box()).allocationId);
        expect((await write).message).toBe(CALL_WAS_CUT);
        expect(await one.state()).toBe("stopped");
    });
});
