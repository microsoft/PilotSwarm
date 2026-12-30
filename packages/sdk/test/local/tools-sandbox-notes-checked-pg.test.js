/**
 * Small faults of sandboxes that a review of the code found, each one on PostgreSQL with a provider that the test controls.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createCatalog } from "../helpers/cms-helpers.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import { SKILL_FILES_CALL } from "../../dist/tools-sandbox-call-end.js";
import { describeEarlierCalls } from "../../dist/tools-sandbox-earlier-calls.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "notes-checked" };
const TOOLS = ["bash", "stop_bash", "view"].map(name => ({ name, parameters: { type: "object" } }));
const catalogOf = revision => ({ ref: buildToolsSandboxCatalogRef("small", revision, "agent"), digest: computeToolsSandboxCatalogDigest(TOOLS), tools: TOOLS });
const within = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(resolve, ms, "no answer").unref())]);

/** A Shared sandbox with one session. `run` answers the commands, `look` says what became of one. */
async function withSandbox({ open, run, move, look = async () => ({ status: "running" }), dispatcher = {} }, body) {
    const env = getEnv();
    const catalog = await createCatalog(env);
    try {
        const profile = { profileId: "small", revision: "r1", label: "Small", accessSummary: "isolated", modes: ["shared", "dedicated"], available: true,
            programs: TOOLS.map(({ name }) => name), supportsBackground: true, idleTimeoutSeconds: 300 };
        const provider = {
            id: "notes",
            listProfiles: async () => [{ ...profile }],
            acquire: async ({ binding, workspace, catalog: tools }) => (open?.(), { kind: "managed", startId: `start-${binding.allocationId}`,
                workspaceRevision: workspace?.revision ?? null, catalogDigest: tools?.digest || null, sandbox: {
                    invoke: async (call, signal) => ({ callId: call.callId, ref: call.ref, result: "", exitCode: 0, jobTreeState: "exited", ...await run?.(call, signal) }),
                    lookup: async ref => {
                        const answer = await look(ref);
                        return answer.status === "completed" ? { status: "completed", outcome: { callId: ref.callId, ref, result: "", exitCode: 0, ...answer.outcome } } : answer;
                    },
                    cancel: async () => {}, moveToBackground: async ids => { move?.(ids); }, readOutput: async () => new Uint8Array(),
                } }),
            releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const worker = ownerId => new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog), writerLeases: createCmsCheckoutWriterLeaseStore(catalog), ownerId, ...dispatcher });
        const checkoutRef = `chk-${randomUUID()}`;
        const workspace = { workspaceRef: `ws:${checkoutRef}`, revision: "w1", workingDirectory: { folder: "work", relativePath: "" },
            folders: [{ name: "work", sourceRef: `src:${checkoutRef}`, checkoutRef, readOnly: false, required: true }] };
        const { sandbox: { sandboxId } } = await catalog.reserveSharedToolsSandbox({ requestKey: randomUUID(), owner: OWNER, name: `box-${randomUUID().slice(0, 8)}`,
            inputHash: "same", providerId: "notes", profileId: "small", profileRevision: "r1" });
        await catalog.completeSharedToolsSandboxRetention({ sandboxId, workspaceRef: workspace.workspaceRef, workspaceRevision: workspace.revision });
        const sessionId = randomUUID();
        await catalog.createSession(sessionId, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId } });
        const call = (callId, more = {}) => ({ sessionId, role: "agent", callId, turnId: "turn-1", sourceCallId: callId, name: "bash", arguments: { command: callId },
            executionClass: "write", catalog: catalogOf("r1"), workspace, ...more });
        const processor = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, listLocalProviderIds: () => ["notes"] });
        const cleanUp = () => processor.drain();
        const observe = () => processor.observeRunningJobs();
        const stop = async () => {
            const { version } = await catalog.getToolsSandbox(sandboxId);
            await catalog.requestToolsSandboxComputeStop({ sandboxId, expectedVersion: version, isAdmin: true });
            await cleanUp();
            expect((await catalog.getToolsSandbox(sandboxId)).computeState).toBe("stopped");
        };
        const rows = async () => (await catalog.pool.query(`SELECT call_id, status, job_tree_state FROM "${env.cmsSchema}".managed_tool_calls WHERE session_id = $1`, [sessionId])).rows;
        const query = async (sql) => (await catalog.pool.query(sql.replaceAll("$S", `"${env.cmsSchema}"`))).rows;
        const locks = async () => (await catalog.pool.query(`SELECT count(*)::int AS n FROM "${env.cmsSchema}".checkout_writer_leases WHERE sandbox_id = $1`, [sandboxId])).rows[0].n;
        await body({ catalog, profile, worker, call, cleanUp, observe, stop, rows, locks, query, sandboxId, sessionId, workspace });
    } finally {
        await catalog.close();
    }
}

describe("a sandbox", { timeout: 60_000 }, () => {
    it("a restart with a new image needs one connection to the database, and its event is written", async () => {
        vi.stubEnv("PILOTSWARM_CMS_PG_POOL_MAX", "1");
        try {
            await withSandbox({}, async ({ catalog, profile, worker, call, stop, sessionId }) => {
                const dispatcher = worker("w1");
                await dispatcher.invoke(call("first"));
                await stop();
                profile.revision = "r2";
                const began = Date.now();
                await dispatcher.invoke(call("second"));
                expect((await catalog.getSessionEvents(sessionId)).map(event => event.eventType)).toContain("tools_sandbox.profile_repinned");
                expect(Date.now() - began).toBeLessThan(5_000);
            });
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("the note about a restart waits for a command whose answer the agent reads", async () => {
        const turn = new AbortController();
        await withSandbox({ run: async ({ callId }) => { if (callId === "stopped") turn.abort(); } }, async ({ worker, call, stop }) => {
            const dispatcher = worker("w1");
            await dispatcher.invoke(call("first"));
            await stop();
            // load_skill copies its files with a command of its own, and the agent does not see the output.
            expect((await dispatcher.invoke(call("copy", { sourceCallId: `load${SKILL_FILES_CALL}0` }))).sandboxNote).toBeUndefined();
            await dispatcher.invoke(call("stopped", { signal: turn.signal })).catch(() => {});
            expect((await dispatcher.invoke(call("next", { turnId: "turn-2" }))).sandboxNote).toMatch(/restarted/);
            expect((await dispatcher.invoke(call("last", { turnId: "turn-2" }))).sandboxNote).toBeUndefined();
        });
    });

    it("a turn that starts again waits for the release of its lost pod as long as the first attempt would", async () => {
        const never = new Promise(() => {});
        await withSandbox({ run: () => never, dispatcher: { acquireStoppingMaxWaitMs: 1_000 } }, async ({ catalog, worker, call, rows, sandboxId, sessionId, workspace }) => {
            void worker("w1").invoke(call("lost"));
            await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
            const { allocationId } = await catalog.getToolsSandbox(sandboxId);
            await catalog.reportToolsSandboxAllocationLost({ sandboxId, allocationId, errorCode: "ALLOCATION_LOST" });
            let over = false;
            const answer = await within(worker("w2").reconcileOutstandingCalls({ sessionId, role: "agent", turnId: "turn-1", catalog: catalogOf("r1"), workspace, giveUp: () => over }), 8_000);
            over = true;
            expect(answer).toMatchObject({ blocked: false, resolved: [{ callId: "lost" }] });
            expect(await rows()).toMatchObject([{ status: "failed", job_tree_state: "unknown" }]);
        });
    });

    it("stop_bash waits only for its own command, and finds it by the name that the tool gave it", async () => {
        const stopped = new Set();
        await withSandbox({
            run: async ({ name, callId }) => name === "stop_bash" ? void stopped.add("server") : { result: { textResultForLlm: `started\n<shellId: ${callId}-shell>` }, jobTreeState: "running" },
            look: async ({ callId }) => stopped.has(callId) ? { status: "completed", outcome: { jobTreeState: "exited" } } : { status: "running" },
            dispatcher: { stopPollMaxMs: 20_000 },
        }, async ({ worker, call, rows }) => {
            const dispatcher = worker("w1");
            await dispatcher.invoke(call("server"));
            await dispatcher.invoke(call("other"));
            const began = Date.now();
            await dispatcher.invoke(call("stop", { name: "stop_bash", arguments: { shellId: "server-shell" } }));
            const took = Date.now() - began;
            expect((await rows()).find(row => row.call_id === "server").job_tree_state).toBe("exited");
            expect(took).toBeLessThan(5_000);
        });
    });

    it("a stopped command that ends some seconds later gives its folder back at once", async () => {
        let end;
        const ended = new Promise(resolve => { end = resolve; });
        await withSandbox({ run: async () => { await ended; }, dispatcher: { stopPollMaxMs: 300 } }, async ({ worker, call, rows, locks, sessionId, workspace }) => {
            const dispatcher = worker("w1");
            const command = dispatcher.invoke(call("slow")).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
            await dispatcher.cancelCall({ sessionId, role: "agent", callId: "slow", catalog: catalogOf("r1"), workspace });
            expect(await rows()).toMatchObject([{ status: "cancelled", job_tree_state: "running" }]);
            end();
            await command;
            expect(await rows()).toMatchObject([{ status: "completed", job_tree_state: "exited" }]);
            expect(await locks()).toBe(0);
        });
    });

    it("a turn that starts again with two open commands waits only once for their lost pod", async () => {
        const never = new Promise(() => {});
        await withSandbox({ run: () => never, dispatcher: { acquireStoppingMaxWaitMs: 4_000 } }, async ({ catalog, worker, call, rows, sandboxId, sessionId, workspace }) => {
            const first = worker("w1");
            void first.invoke(call("one"));
            void first.invoke(call("two"));
            await vi.waitFor(async () => expect(await rows()).toHaveLength(2), 10_000);
            const { allocationId } = await catalog.getToolsSandbox(sandboxId);
            await catalog.reportToolsSandboxAllocationLost({ sandboxId, allocationId, errorCode: "ALLOCATION_LOST" });
            const began = Date.now();
            const { resolved } = await worker("w2").reconcileOutstandingCalls({ sessionId, role: "agent", turnId: "turn-1", catalog: catalogOf("r1"), workspace, giveUp: () => Date.now() - began > 15_000 });
            expect(resolved.map(({ callId }) => callId).sort()).toEqual(["one", "two"]);
            expect(Date.now() - began).toBeGreaterThanOrEqual(4_000);
            expect(Date.now() - began).toBeLessThan(7_000);
        });
    });

    it("the end that the sandbox proves is written also when the row was closed during the question", async () => {
        let asked, answer;
        const question = new Promise(resolve => { asked = resolve; });
        const answered = new Promise(resolve => { answer = resolve; });
        await withSandbox({ run: () => new Promise(() => {}), look: async () => { asked(); await answered; return { status: "completed", outcome: { jobTreeState: "exited" } }; } },
            async ({ catalog, worker, call, rows, locks, sandboxId, sessionId, workspace }) => {
                const dispatcher = worker("w1");
                void dispatcher.invoke(call("slow"));
                await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
                const { lifetimeId } = await catalog.getSessionSandboxBinding(sessionId);
                const cancel = dispatcher.cancelCall({ sessionId, role: "agent", callId: "slow", catalog: catalogOf("r1"), workspace });
                await question;
                await catalog.completeManagedToolCall({ sandboxId, lifetimeId, role: "agent", callId: "slow", executionClass: "write", status: "cancelled", jobTreeState: "unknown", outcome: { end: "noResult" } });
                answer();
                expect(await cancel).toMatchObject({ jobTreeState: "exited" });
                expect(await rows()).toMatchObject([{ status: "completed", job_tree_state: "exited" }]);
                expect(await locks()).toBe(0);
            });
    });

    it("the end of a command of an earlier pod is told without a question to the new one", async () => {
        const asked = [];
        await withSandbox({ run: async () => ({ jobTreeState: "running" }), look: async ({ callId }) => { asked.push(callId); return { status: "running" }; } },
            async ({ worker, call, stop, sessionId, workspace }) => {
                const dispatcher = worker("w1");
                await dispatcher.invoke(call("server"));
                await stop();
                await dispatcher.invoke(call("other", { turnId: "turn-2" }));
                asked.length = 0;
                expect(await dispatcher.cancelCall({ sessionId, role: "agent", callId: "server", catalog: catalogOf("r1"), workspace }))
                    .toEqual({ callId: "server", found: true, jobTreeState: "exited" });
                expect(asked).toEqual([]);
            });
    });

    it.each(["control", "agent"])("a call that is sent again closes its row also when its end was ordered: %s", async (role) => {
        let ended = false;
        await withSandbox({ run: () => new Promise(() => {}), look: async () => ended ? { status: "completed", outcome: { jobTreeState: "exited" } } : { status: "running" },
            dispatcher: { lookupPollMaxMs: 1_000 } }, async ({ worker, call, rows, locks, query }) => {
            const again = call("checkout", { role, ...(role === "control" ? { turnId: null } : {}) });
            void worker("w1").invoke(again).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
            await query("UPDATE $S.managed_tool_calls SET cancel_requested_at = now()");
            ended = true;
            expect(await worker("w1").invoke(again)).toMatchObject({ exitCode: 0, jobTreeState: "exited" });
            expect(await rows()).toMatchObject([{ status: "completed", job_tree_state: "exited" }]);
            expect(await locks()).toBe(0);
        });
    });

    it("a call whose answer got lost writes the end that it hears, also when somebody closed its row during the question", async () => {
        let asked, answer;
        const question = new Promise(resolve => { asked = resolve; });
        const answered = new Promise(resolve => { answer = resolve; });
        await withSandbox({ run: async () => { throw new Error("The connection was lost."); },
            look: async () => { asked(); await answered; return { status: "completed", outcome: { jobTreeState: "exited" } }; } },
            async ({ catalog, worker, call, rows, locks, sandboxId, sessionId }) => {
                const command = worker("w1").invoke(call("slow", { signal: new AbortController().signal })).catch(() => {});
                await question;
                const { lifetimeId } = await catalog.getSessionSandboxBinding(sessionId);
                await catalog.completeManagedToolCall({ sandboxId, lifetimeId, role: "agent", callId: "slow", executionClass: "write", status: "cancelled", jobTreeState: "running", outcome: { end: "noResult" } });
                answer();
                await command;
                expect(await rows()).toMatchObject([{ status: "completed", job_tree_state: "exited" }]);
                expect(await locks()).toBe(0);
            });
    });

    it("the note about a restart stays until a conversation with it is saved: the next attempt reads it before its prompt and with its first command", async () => {
        await withSandbox({}, async ({ catalog, worker, call, stop, sandboxId, sessionId }) => {
            const listOf = async (turnId) => describeEarlierCalls(await createCmsManagedToolCallJournalStore(catalog)
                .listCallsOfTurns({ sandboxId, lifetimeId: (await catalog.getSessionSandboxBinding(sessionId)).lifetimeId, turnIds: [turnId], limit: 20 }));
            // This session never had a command in the sandbox before its restart: another member did.
            const other = randomUUID();
            await catalog.createSession(other, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId } });
            await worker("w0").invoke(call("server", { sessionId: other }));
            await stop();
            const first = worker("w1");
            expect((await first.invoke(call("test"))).sandboxNote).toMatch(/restarted/);
            for (let n = 0; n < 21; n += 1) expect((await first.invoke(call(`more-${n}`))).sandboxNote).toBeUndefined();
            // The Worker dies here.
            expect(await listOf("turn-1")).toContain("The sandbox was restarted");
            const next = worker("w2");
            expect((await next.invoke(call("again"))).sandboxNote).toMatch(/restarted/);
            await next.restartNoteSaved(sessionId);
            expect(await listOf("turn-1")).not.toContain("restarted");
            expect((await worker("w3").invoke(call("later", { turnId: "turn-2" }))).sandboxNote).toBeUndefined();
        });
    });

    it("a session that was deleted and restored gets the note about a restart once", async () => {
        await withSandbox({}, async ({ catalog, worker, call, stop, sandboxId, sessionId }) => {
            await worker("w1").invoke(call("before"));
            await catalog.softDeleteSession(sessionId);
            await catalog.createSession(sessionId, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId } });
            const dispatcher = worker("w2");
            await dispatcher.invoke(call("server"));
            await stop();
            expect((await dispatcher.invoke(call("test"))).sandboxNote).toMatch(/restarted/);
            await dispatcher.restartNoteSaved(sessionId);
            expect((await worker("w3").invoke(call("later", { turnId: "turn-2" }))).sandboxNote).toBeUndefined();
        });
    });

    it("a stop between the note and the save is news: the note about it stays", async () => {
        await withSandbox({}, async ({ worker, call, stop, sessionId }) => {
            const dispatcher = worker("w1");
            await dispatcher.invoke(call("server"));
            await stop();
            expect((await dispatcher.invoke(call("test"))).sandboxNote).toMatch(/restarted/);
            await stop();
            await dispatcher.restartNoteSaved(sessionId);
            expect((await dispatcher.invoke(call("build", { turnId: "turn-2" }))).sandboxNote).toMatch(/restarted/);
        });
    });

    it("the next run of the model gets the note again when the conversation of the last one was not saved", async () => {
        await withSandbox({}, async ({ worker, call, stop, sessionId }) => {
            const dispatcher = worker("w1");
            await dispatcher.invoke(call("server"));
            await stop();
            expect((await dispatcher.invoke(call("test"))).sandboxNote).toMatch(/restarted/);
            dispatcher.forgetRestartNote(sessionId);
            // This run makes no command, and its conversation is saved.
            await dispatcher.restartNoteSaved(sessionId);
            expect((await dispatcher.invoke(call("build", { turnId: "turn-2" }))).sandboxNote).toMatch(/restarted/);
        });
    });

    it("a message in the turn moves the commands to the background, but not the copy of a skill", async () => {
        const moved = [];
        const turn = new AbortController();
        await withSandbox({ run: () => new Promise(() => {}), move: ids => moved.push(...ids) }, async ({ catalog, worker, call, rows, sessionId }) => {
            const dispatcher = worker("w1");
            for (const [id, sourceCallId] of [["copy", `load${SKILL_FILES_CALL}0`], ["build", "build"]]) void dispatcher.invoke(call(id, { sourceCallId, signal: turn.signal })).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(2), 10_000);
            await dispatcher.moveWaitingCallsToBackground(sessionId, (await catalog.getSessionSandboxBinding(sessionId)).lifetimeId, turn.signal);
            expect(moved).toEqual(["build"]);
        });
    });

    it("the end of a read that failed without a proof is still ordered in its pod", async () => {
        const asked = [];
        await withSandbox({ run: async () => { throw new Error("The connection was lost."); }, look: async ({ callId }) => { asked.push(callId); return { status: "running" }; } },
            async ({ worker, call, rows, sessionId, workspace }) => {
                const dispatcher = worker("w1");
                await dispatcher.invoke(call("long", { executionClass: "read" })).catch(() => {});
                expect(await rows()).toMatchObject([{ status: "failed", job_tree_state: "exited" }]);
                asked.length = 0;
                await dispatcher.cancelCall({ sessionId, role: "agent", callId: "long", catalog: catalogOf("r1"), workspace });
                expect(asked).toContain("long");
            });
    });

    it("a member that leaves waits for the renewal of a save lock, and keeps the lock", async () => {
        await withSandbox({}, async ({ catalog, worker, call, cleanUp, locks, query, sandboxId, sessionId, workspace }) => {
            await worker("w1").invoke(call("before"));
            const { lifetimeId } = await catalog.getSessionSandboxBinding(sessionId);
            await catalog.reserveCheckoutWriterLeases({ checkoutRefs: [workspace.folders[0].checkoutRef], sandboxId, sessionId, lifetimeId, role: "control", holderId: "save", callId: "art:1", leaseEpoch: 1 });
            await query("UPDATE $S.checkout_writer_leases SET updated_at = now() - interval '46 seconds'");
            await catalog.softDeleteSession(sessionId);
            const save = new pg.Client(getEnv().store);
            await save.connect();
            try {
                await save.query("BEGIN");
                const { rows: [{ pid }] } = await save.query("SELECT pg_backend_pid() AS pid");
                // It began in time, and it is not committed yet.
                await save.query(`UPDATE "${getEnv().cmsSchema}".checkout_writer_leases SET updated_at = clock_timestamp()`);
                const left = cleanUp();
                await vi.waitFor(async () => expect((await save.query("SELECT 1 FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))", [pid])).rows).not.toEqual([]), 10_000);
                await save.query("COMMIT");
                await left;
            } finally { await save.end(); }
            expect(await locks()).toBe(1);
            await query("UPDATE $S.checkout_writer_leases SET updated_at = now() - interval '46 seconds'");
            await query("UPDATE $S.tools_sandbox_cleanup SET next_attempt_at = now() WHERE status = 'pending'");
            await cleanUp();
            expect(await locks()).toBe(0);
        });
    });

    it.each(["orders its end", "closes its row"])("a call that is sent again writes the end that it hears, when somebody %s during the question", async (what) => {
        let during, heard;
        await withSandbox({ run: () => new Promise(() => {}), look: async () => { if (heard) throw new Error("No second answer."); await during?.(); return { status: "completed", outcome: { jobTreeState: "exited" } }; } },
            async ({ catalog, worker, call, rows, locks, query, sandboxId, sessionId }) => {
                void worker("w1").invoke(call("checkout")).catch(() => {});
                await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
                const { lifetimeId } = await catalog.getSessionSandboxBinding(sessionId);
                const closes = what !== "orders its end";
                during = async () => {
                    during = undefined;
                    heard = true;
                    await query("UPDATE $S.managed_tool_calls SET cancel_requested_at = now()");
                    if (closes) await catalog.completeManagedToolCall({ sandboxId, lifetimeId, role: "agent", callId: "checkout", executionClass: "write", status: "cancelled", jobTreeState: "running", outcome: { end: "noResult" } });
                };
                await worker("w1").invoke(call("checkout")).catch(() => {});
                expect(await rows()).toMatchObject([{ status: "completed", job_tree_state: "exited" }]);
                expect(await locks()).toBe(0);
            });
    });

    it("the renewal of two save locks takes them in the order of their names, as a member that leaves does", async () => {
        await withSandbox({}, async ({ catalog, worker, call, sandboxId, sessionId }) => {
            await worker("w1").invoke(call("before"));
            const { lifetimeId } = await catalog.getSessionSandboxBinding(sessionId);
            const holder = { sandboxId, sessionId, lifetimeId, role: "control", holderId: "save", callId: "art:1", leaseEpoch: 1 };
            const [a, b] = ["chk-a", "chk-b"].map(name => `${name}-${randomUUID()}`);
            for (const ref of [b, a]) await catalog.reserveCheckoutWriterLeases({ checkoutRefs: [ref], ...holder });
            const lock = `SELECT 1 FROM "${getEnv().cmsSchema}".checkout_writer_leases WHERE checkout_ref = $1 FOR UPDATE`;
            const leaves = new pg.Client(getEnv().store);
            await leaves.connect();
            try {
                await leaves.query("BEGIN");
                const { rows: [{ pid }] } = await leaves.query("SELECT pg_backend_pid() AS pid");
                await leaves.query(lock, [a]);
                const renewed = catalog.transitionCheckoutWriterLeaseState({ checkoutRefs: [b, a], ...holder, leaseState: "active" });
                await vi.waitFor(async () => expect((await leaves.query("SELECT 1 FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))", [pid])).rows).not.toEqual([]), 10_000);
                await leaves.query(`${lock} NOWAIT`, [b]);
                await leaves.query("COMMIT");
                expect(await renewed).toBe(2);
            } finally { await leaves.end(); }
        });
    });

    it("the clean-up keeps an open command whose end was ordered until the sandbox answers, but not for ever", async () => {
        let reachable = false;
        await withSandbox({ run: () => new Promise(() => {}), look: async () => {
            if (!reachable) throw new Error("No answer.");
            return { status: "completed", outcome: { jobTreeState: "exited" } };
        } }, async ({ worker, call, observe, rows, query }) => {
            const dispatcher = worker("w1");
            for (const id of ["done", "old"]) void dispatcher.invoke(call(id)).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(2), 10_000);
            await query("UPDATE $S.sessions SET state = 'idle'");
            await query("UPDATE $S.managed_tool_calls SET cancel_requested_at = now() - CASE call_id WHEN 'old' THEN interval '11 minutes' ELSE interval '1 minute' END");
            const states = async () => Object.fromEntries((await rows()).map(row => [row.call_id, [row.status, row.job_tree_state]]));
            await observe();
            expect(await states()).toMatchObject({ done: ["pending", expect.anything()], old: ["cancelled", "unknown"] });
            reachable = true;
            await query("UPDATE $S.managed_tool_calls SET job_observed_at = NULL");
            await observe();
            expect(await states()).toEqual({ done: ["completed", "exited"], old: ["completed", "exited"] });
        });
    });

    it.each(["agent", "control"])("a command whose end was ordered long ago closes also when no channel opens, and its folder stays locked: %s", async (role) => {
        let open = () => {};
        await withSandbox({ open: () => open(), run: () => new Promise(() => {}) }, async ({ worker, call, observe, rows, locks, query }) => {
            void worker("w1").invoke(call("write", role === "agent" ? {} : { role, turnId: null })).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
            open = () => { throw new Error("No channel."); };
            await query("UPDATE $S.sessions SET state = 'idle'");
            for (const [minutes, status, tree] of [[1, "pending", "running"], [11, "cancelled", "unknown"]]) {
                await query(`UPDATE $S.managed_tool_calls SET job_observed_at = NULL, cancel_requested_at = now() - interval '${minutes} minutes'`);
                await observe();
                expect(await rows()).toMatchObject([{ status, job_tree_state: tree }]);
            }
            expect(await locks()).toBe(1);
        });
    });

    it("only the clock of the database says how old an order is, and to give up is no activity", async () => {
        await withSandbox({ run: () => new Promise(() => {}), look: async () => { throw new Error("No answer."); } }, async ({ worker, call, observe, rows, query }) => {
            void worker("w1").invoke(call("write")).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
            await query("UPDATE $S.sessions SET state = 'idle'");
            const ordered = async (minutes) => {
                await query(`UPDATE $S.managed_tool_calls SET job_observed_at = NULL, updated_at = now() - interval '1 hour', cancel_requested_at = now() - interval '${minutes} minutes'`);
                await query("UPDATE $S.tools_sandboxes SET last_activity_at = now() - interval '1 hour'");
                await observe();
            };
            vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 });
            try {
                await ordered(8);
            } finally { vi.useRealTimers(); }
            expect(await rows()).toMatchObject([{ status: "pending" }]);
            await ordered(11);
            expect(await rows()).toMatchObject([{ status: "cancelled", job_tree_state: "unknown" }]);
            expect(await query("SELECT c.updated_at < now() - interval '59 minutes' AS call, b.last_activity_at < now() - interval '59 minutes' AS sandbox FROM $S.managed_tool_calls c JOIN $S.tools_sandboxes b USING (sandbox_id)"))
                .toEqual([{ call: true, sandbox: true }]);
        });
    });

    it.each([["the pod says that it still runs", { status: "running" }], ["nobody answers", null]])("the result of a command that was closed without a proof comes later, once: %s", async (_what, first) => {
        let look = async () => { if (!first) throw new Error("No answer."); return first; };
        await withSandbox({ run: () => new Promise(() => {}), look: () => look() }, async ({ catalog, worker, call, observe, rows, locks, query, sessionId }) => {
            void worker("w1").invoke(call("build")).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
            const ordered = async (minutes) => {
                await query(`UPDATE $S.managed_tool_calls SET job_observed_at = NULL, cancel_requested_at = now() - interval '${minutes} minutes'`);
                await observe();
                return [...await rows(), await locks()];
            };
            await catalog.updateSession(sessionId, { state: "idle" });
            expect(await ordered(1)).toMatchObject([{ status: "pending" }, 1]);
            expect(await ordered(11)).toMatchObject([{ status: "cancelled" }, 1]);
            look = async () => ({ status: "completed", outcome: { jobTreeState: "running", exitCode: 7, result: "built" } });
            expect(await ordered(12)).toMatchObject([{ status: "completed", job_tree_state: "running" }, 1]);
            look = async () => ({ status: "completed", outcome: { jobTreeState: "exited", exitCode: 8, result: "other" } });
            expect(await ordered(13)).toMatchObject([{ status: "completed", job_tree_state: "exited" }, 0]);
            expect(await query("SELECT exit_code, outcome->>'result' AS result FROM $S.managed_tool_calls")).toEqual([{ exit_code: 7, result: "built" }]);
            // The card in the portal gets both, under the same ID.
            expect((await catalog.getSessionEvents(sessionId)).filter(({ eventType }) => eventType === "tool.execution_complete").map(({ data }) => [data.toolCallId, data.status])).toEqual([["build", "cancelled"], ["build", "completed"]]);
        });
    });

    it("a result that comes after somebody closed the row as unknown is the answer for the caller too", async () => {
        await withSandbox({ run: () => new Promise(() => {}) }, async ({ catalog, worker, call, rows, query, sessionId }) => {
            void worker("w1").invoke(call("build")).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
            const [{ sandbox_id: sandboxId, lifetime_id: lifetimeId }] = await query("SELECT sandbox_id, lifetime_id FROM $S.managed_tool_calls");
            const record = await createCmsManagedToolCallJournalStore(catalog).getCall({ sandboxId, lifetimeId, role: "agent", callId: "build", sessionId });
            await query(`UPDATE $S.managed_tool_calls SET status = 'cancelled', job_tree_state = 'unknown', cancel_requested_at = now(), outcome = '{"end":"noResult","error":"It may still run."}'`);
            const outcome = { callId: "build", ref: {}, result: "built", exitCode: 0, jobTreeState: "exited" };
            // The turn ends in this moment, and the call has heard its result already.
            await expect(worker("w2")._endOfEndedTurn(record, undefined, new Error("The turn is over."), { end: "result", tree: "exited", restarted: false, outcome })).resolves.toMatchObject({ result: "built" });
            expect(await rows()).toMatchObject([{ status: "completed", job_tree_state: "exited" }]);
        });
    });

    it("a late running in the row of an ended session hides no command whose end was ordered", async () => {
        let asked = 0;
        let look = async () => { asked += 1; throw new Error("No answer."); };
        await withSandbox({ run: () => new Promise(() => {}), look: () => look() }, async ({ catalog, worker, call, observe, rows, locks, query, sessionId }) => {
            void worker("w1").invoke(call("write")).catch(() => {});
            await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 10_000);
            const again = async () => { await query("UPDATE $S.managed_tool_calls SET job_observed_at = NULL"); await observe(); return [...await rows(), await locks()]; };
            await catalog.updateSession(sessionId, { state: "completed" });
            await query("UPDATE $S.managed_tool_calls SET cancel_requested_at = now()");
            expect(await again()).toMatchObject([{ status: "pending" }, 1]);
            await catalog.updateSession(sessionId, { state: "running" });
            expect(await again()).toMatchObject([{ status: "pending" }, 1]);
            expect(asked).toBe(2);
            await query("UPDATE $S.managed_tool_calls SET cancel_requested_at = now() - interval '11 minutes'");
            expect(await again()).toMatchObject([{ status: "cancelled", job_tree_state: "unknown" }, 1]);
            look = async () => ({ status: "completed", outcome: { jobTreeState: "exited" } });
            expect(await again()).toMatchObject([{ status: "completed", job_tree_state: "exited" }, 0]);
        });
    });
});
