/**
 * Finished commands of sandboxes lose their arguments and their result in the database, on a real PostgreSQL, one day after the result is in a
 * saved conversation. The row stays, so the same request does nothing a second time. Two kinds of rows are deleted: those of a deleted
 * session, and reads of the portal after 7 days. A command that somebody still needs keeps its content.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Empties, ModelEnds
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog, ToolsSandboxCleanupProcessor, ToolsSandboxDispatcher, ToolsSandboxProviderRegistry, buildToolsSandboxCatalogRef, computeToolsSandboxCatalogDigest,
    computeToolsSandboxInputHash } from "../../dist/index.js";
import { createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../dist/tools-sandbox-journal.js";
import { CALL_DID_NOT_START, CALL_GAVE_NO_RESULT, CALL_WAS_CUT, entryOf, recoveredToolEvent, recoveredToolResult } from "../../dist/tools-sandbox-call-end.js";
import { describeEarlierCalls } from "../../dist/tools-sandbox-earlier-calls.js";
import { toolsSandboxEmptyCallsMigration } from "../../dist/migrations/tools-sandbox-empty-calls-0128.js";
import { resolveToolsSandboxCallRetentionHours } from "../../dist/worker.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 120_000 };
const OWNER = { provider: "dev", subject: "alice" };
const TOOLS = [{ name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } }];
const CATALOG = { ref: buildToolsSandboxCatalogRef("linux", "r1", "v2"), digest: computeToolsSandboxCatalogDigest(TOOLS), tools: TOOLS };
const PROFILE = { providerId: "boxes", profileId: "linux", profileRevision: "r1" };
const DAY = 86_400;
const CANCELLED = "Cancelled before it gave a result.";
const DONE = "This command was completed before. Its result is no longer kept.";

/** A session with a sandbox in the real store, and a provider that answers as `x.invoke` says. */
async function withStore(body) {
    const catalog = await PgSessionCatalog.create(getEnv().store, getEnv().cmsSchema);
    await catalog.initialize();
    const query = async (sql, args = []) => (await catalog.pool.query(sql.replaceAll("$S", `"${getEnv().cmsSchema}"`), args)).rows;
    const answer = ({ callId, ref }, more = {}) => ({ callId, ref, result: `output of ${callId}`, exitCode: 0, jobTreeState: "exited", ...more });
    const x = { sent: [], invoke: async (call) => answer(call), lookup: async (ref) => ({ status: "completed", outcome: answer({ callId: ref.callId, ref }) }) };
    const provider = {
        id: PROFILE.providerId,
        listProfiles: async () => [{ profileId: "linux", revision: "r1", label: "Linux", accessSummary: "isolated", modes: ["shared", "dedicated"], available: true, programs: ["bash"] }],
        acquire: async ({ binding, workspace, catalog: tools }) => ({ kind: "managed", startId: `start-${binding.allocationId}`, workspaceRevision: workspace?.revision ?? null, catalogDigest: tools?.digest || null,
            sandbox: { invoke: async (call, signal) => { x.sent.push(call.callId); return await x.invoke(call, signal); }, lookup: async (ref) => await x.lookup(ref), cancel: async () => ({ accepted: true }), readOutput: async () => ({ data: "", eof: true }) } }),
        releaseSession: async () => {}, stop: async () => {}, release: async () => {},
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const dispatcher = new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority: createCmsToolsSandboxAuthorityStore(catalog), journal: createCmsManagedToolCallJournalStore(catalog),
        writerLeases: createCmsCheckoutWriterLeaseStore(catalog), ownerId: "worker-1", lookupPollIntervalMs: 50, lookupPollMaxMs: 1_500 });
    const session = async ({ shared, folder, id = randomUUID() } = {}) => {
        await catalog.createSession(id, { owner: OWNER, ...(shared ? { toolsSandbox: { kind: "shared", sandboxId: shared } }
            : { toolsSandbox: { kind: "dedicated", profileId: "linux" }, resolvedToolsSandboxProfile: PROFILE }) });
        await catalog.updateSession(id, { orchestrationId: `session-${id}`, state: "idle" });
        const { sandboxId, lifetimeId } = await catalog.requireSessionSandboxBinding(id);
        const checkoutRef = `chk:${folder ?? id}`;
        const workspace = { workspaceRef: "ws", revision: "w1", workingDirectory: { folder: "work", relativePath: "" }, folders: [{ name: "work", sourceRef: "src", checkoutRef, readOnly: false, required: true }] };
        const one = { id, sandboxId, lifetimeId, checkoutRef,
            /** A command of a turn, or one of the portal. `callId` as the Worker makes it. */
            run: async ({ role = "agent", turn = 1, turnName = `0.${turn}`, callId = role === "agent" ? `t:0.${turn}:${randomUUID()}` : `portal:${randomUUID()}`, executionClass = "write", command = "true", signal, turnId = role === "agent" ? turnName : null } = {}) => {
                if (role === "agent") await catalog.turnStart(id, turn, [], undefined, undefined, true);
                return await dispatcher.invoke({ sessionId: id, role, callId, turnId, sourceCallId: callId, name: "bash", arguments: { command }, executionClass, catalog: CATALOG, workspace, ...(signal ? { signal } : {}) });
            },
            /** The calls that still have their content. */
            full: async () => (await one.rows()).filter((row) => row.content_removed_at === null).map((row) => row.call_id),
            rows: async () => await query("SELECT * FROM $S.managed_tool_calls WHERE session_id = $1 ORDER BY created_at, call_id", [id]),
            /** Changes the only row, or the row of this call. */
            set: async (values, callId = null) => await query(`UPDATE $S.managed_tool_calls SET ${values} WHERE session_id = $1 AND ($2::text IS NULL OR call_id = $2)`, [id, callId]),
        };
        return one;
    };
    /** A finished command whose result the model knows for two days. Only this one row, and nothing keeps it. */
    const oldCommand = async (more) => {
        const one = await session(more);
        await one.run();
        await one.set("told_at = now() - interval '2 days', updated_at = now() - interval '2 days'");
        return one;
    };
    const empty = async () => await catalog.emptyToolsSandboxCalls(DAY);
    const pass = async () => await new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, listLocalProviderIds: () => [provider.id] }).processOnce();
    try {
        await body({ x, catalog, query, dispatcher, session, oldCommand, empty, pass, answer });
    } finally { await catalog.close(); }
}

it("a finished command loses its content one day after its result is in a saved conversation, and not before. Its row stays, with all that a second try needs", TIMEOUT, async () => {
    await withStore(async ({ session, oldCommand, empty, catalog }) => {
        const old = await oldCommand(), young = await session(), [before] = await old.rows();
        await young.run();
        expect(await catalog.markToolsSandboxCallsTold(young.id, young.lifetimeId, "0.1", "0.1")).toBe(1);
        await young.set("told_at = told_at - interval '23 hours', updated_at = now() - interval '9 days'");
        expect([await empty(), (await old.full()).length, (await young.full()).length]).toEqual([1, 0, 1]);
        const [after] = await old.rows();
        expect(after).toEqual({ ...before, arguments_canonical: "", outcome: null, pinned_context: {}, content_removed_at: expect.any(Date) });
        await young.set("told_at = told_at - interval '1 hour'");
        expect([await empty(), (await young.full()).length, await empty()]).toEqual([1, 0, 0]);
    });
});

it("nothing that somebody wrote or that a command printed is left in an emptied row", TIMEOUT, async () => {
    await withStore(async ({ x, session, empty, query, answer }) => {
        const one = await session();
        x.invoke = async (call) => answer(call, { result: { textResultForLlm: "the secret", resultType: "failure", error: "the secret" }, outputHandle: "secret-output" });
        await one.run({ command: "echo the secret" });
        await query("UPDATE $S.tools_sandboxes SET allocation_id = NULL, compute_state = 'stopped' WHERE sandbox_id = $1", [one.sandboxId]);
        await one.set("told_at = now() - interval '2 days'");
        expect(JSON.stringify(await one.rows())).toContain("the secret");
        expect(await empty()).toBe(1);
        expect(JSON.stringify(await one.rows())).not.toMatch(/secret/);
    });
});

it.each([
    ["agent", "completed", "write", null, DONE, "OUTPUT_EXPIRED"], ["control", "completed", "write", null, DONE, "OUTPUT_EXPIRED"], ["control", "completed", "read", null, DONE, "OUTPUT_EXPIRED"],
    ["control", "failed", "write", { error: "disk full" }, "This command failed before. Its result is no longer kept.", "OUTPUT_EXPIRED"],
    ["agent", "cancelled", "write", { error: "stopped by a person" }, "This command was cancelled before. Its result is no longer kept.", "OUTPUT_EXPIRED"],
    ["agent", "failed", "write", { error: CALL_WAS_CUT, end: "noResult" }, CALL_WAS_CUT, "CALL_OUTCOME_UNKNOWN"],
    ["control", "cancelled", "read", { error: CANCELLED, end: "noResult" }, CANCELLED, "OUTPUT_EXPIRED"],
    ["control", "failed", "read", { error: CALL_GAVE_NO_RESULT, end: "noResult" }, CALL_GAVE_NO_RESULT, "OUTPUT_EXPIRED"],
    ["agent", "failed", "write", { error: CALL_DID_NOT_START, end: "neverStarted" }, CALL_DID_NOT_START, "PROVIDER_UNAVAILABLE"],
])("the same request a month later, of the %s, %s, a %s: it does nothing a second time, and says how it ended and never a result", TIMEOUT, async (role, status, executionClass, outcome, words, code) => {
    await withStore(async ({ x, session, empty, catalog, query }) => {
        const one = await session(), callId = role === "agent" ? "t:0.1:again" : "portal:again";
        const send = () => one.run({ role, callId, executionClass });
        await send();
        await query("UPDATE $S.managed_tool_calls SET status = $2, outcome = COALESCE($3::jsonb, outcome), told_at = CASE WHEN role = 'agent' THEN now() - interval '31 days' END, updated_at = now() - interval '6 days' WHERE session_id = $1",
            [one.id, status, outcome && JSON.stringify(outcome)]);
        const sent = x.sent.length;
        expect(await empty()).toBe(1);
        await expect(send()).rejects.toMatchObject({ code, message: words });
        expect(x.sent.length).toBe(sent);
        // And each other place that tells how a command ended.
        const row = await catalog.getManagedToolCall({ ...one, role, callId });
        expect(row).toMatchObject({ contentRemoved: true, status, argumentsCanonical: null });
        expect(recoveredToolResult(entryOf(row))).toMatchObject({ resultType: "failure", textResultForLlm: words });
        expect(recoveredToolEvent(entryOf(row)).data).toMatchObject({ status, success: false, result: { content: words }, error: words });
        const list = describeEarlierCalls({ calls: [row], total: 1, restarted: false });
        expect(list).toContain(`result: ${JSON.stringify(words)}`);
        expect(list).toContain("arguments: not shown");
    });
});

it("another request with the key of an emptied row is refused, as before", TIMEOUT, async () => {
    await withStore(async ({ session, empty }) => {
        const one = await session(), send = (command) => one.run({ role: "control", callId: "portal:put-back", command });
        await send("true");
        await one.set("updated_at = now() - interval '2 days'");
        expect(await empty()).toBe(1);
        await expect(send("false")).rejects.toMatchObject({ code: "CALL_CONFLICT" });
    });
});

it("a late end, an order to end and a late look change nothing in an emptied row", TIMEOUT, async () => {
    await withStore(async ({ oldCommand, empty, catalog, answer }) => {
        const one = await oldCommand(), [{ call_id: callId }] = await one.rows(), key = { ...one, role: "agent", callId };
        await empty();
        const before = await one.rows(), late = answer({ callId, ref: {} });
        expect(await catalog.completeManagedToolCall({ ...key, executionClass: "write", status: "completed", jobTreeState: "exited", outcome: late, exitCode: 0, outputHandle: "late" })).toBeNull();
        await catalog.markManagedToolCallCancelRequested(key);
        expect(await one.rows()).toEqual(before);
    });
});

it("rule 1: a command keeps its content while something of it can still run, however old it is", TIMEOUT, async () => {
    await withStore(async ({ oldCommand, empty }) => {
        const one = await oldCommand();
        for (const state of ["job_tree_state = 'running'", "job_tree_state = 'unknown'", "status = 'pending', job_tree_state = 'running'"]) {
            await one.set(state);
            expect([state, await empty(), (await one.full()).length]).toEqual([state, 0, 1]);
        }
        await one.set("status = 'completed', job_tree_state = 'exited'");
        expect(await empty()).toBe(1);
    });
});

it("rule 2: a command that no saved conversation knows keeps its content, however old it is. One of a Workflow step or of the portal counts from its end", TIMEOUT, async () => {
    await withStore(async ({ oldCommand, session, empty }) => {
        const held = await oldCommand();
        await held.set("told_at = NULL, updated_at = now() - interval '9 days'");
        const step = await session(), portal = await session();
        await step.run();
        await step.set("turn_id = NULL");
        await portal.run({ role: "control" });
        const left = async () => [await empty(), ...await Promise.all([held, step, portal].map(async (one) => (await one.full()).length))];
        expect(await left()).toEqual([0, 1, 1, 1]);
        for (const one of [step, portal]) await one.set("updated_at = now() - interval '25 hours'");
        expect(await left()).toEqual([2, 1, 0, 0]);
    });
});

it("rule 3: two commands of one agent run in one clone, and the first one is over. It keeps its content while the lock of the clone names it", TIMEOUT, async () => {
    await withStore(async ({ x, session, empty, query, answer }) => {
        const folder = randomUUID(), first = await session({ folder }), ends = {};
        x.invoke = (call) => new Promise((resolve) => { ends[call.callId] = () => resolve(answer(call)); });
        const [a, b] = ["t:0.1:a", "t:0.1:b"];
        const runsA = first.run({ callId: a });
        await expect.poll(() => a in ends, { timeout: 20_000 }).toBe(true);
        const runsB = first.run({ callId: b });
        await expect.poll(() => b in ends, { timeout: 20_000 }).toBe(true);
        ends[a]();
        await runsA;
        const locks = () => query("SELECT call_id FROM $S.checkout_writer_leases WHERE checkout_ref = $1", [first.checkoutRef]);
        expect(await locks()).toEqual([{ call_id: a }]);
        // Both took longer than any limit of a lock without a call.
        await first.set("told_at = now() - interval '2 days'", a);
        await query("UPDATE $S.checkout_writer_leases SET updated_at = now() - interval '2 days'");
        expect(await empty()).toBe(0);
        const other = await session({ folder });
        await expect(other.run()).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
        ends[b]();
        await runsB;
        expect([await locks(), await empty(), await first.full()]).toEqual([[], 1, [b]]);
        x.invoke = async (call) => answer(call);
        await other.run();
    });
});

it("rule 4: a command with a long output keeps its content while its machine lives, because the agent can still read the rest", TIMEOUT, async () => {
    await withStore(async ({ oldCommand, empty, query }) => {
        const one = await oldCommand();
        await one.set("output_handle = 'long-1'");
        expect([await empty(), (await one.full()).length]).toEqual([0, 1]);
        await query("UPDATE $S.tools_sandboxes SET allocation_id = NULL, compute_state = 'stopped' WHERE sandbox_id = $1", [one.sandboxId]);
        expect([await empty(), (await one.full()).length]).toEqual([1, 0]);
    });
});

it("the end of a good turn counts for its commands and for all before, not for what still runs and not for a newer turn", TIMEOUT, async () => {
    await withStore(async ({ session, catalog, query }) => {
        const one = await session();
        for (const [callId, turn, turnName] of [["t:0.1:failed", 1, "0.1"], ["t:0.2:cut", 2, "0.2-first"], ["t:0.2:good", 2, "0.2-second"], ["t:0.2:background", 2, "0.2-second"], ["t:0.10:newer", 10, "0.10"], ["t:1.0:epoch", 11, "1.0"]])
            await one.run({ callId, turn, turnName });
        await one.run({ role: "control", callId: "portal:commit" });
        await one.set("job_tree_state = 'running'", "t:0.2:background");
        const told = async () => (await query("SELECT call_id FROM $S.managed_tool_calls WHERE session_id = $1 AND told_at IS NOT NULL ORDER BY 1", [one.id])).map((row) => row.call_id);
        expect(await catalog.markToolsSandboxCallsTold(one.id, one.lifetimeId, "0.2-second", "0.2")).toBe(2);
        // The other attempt of turn 2 has the same number and another name. The next good turn counts for it.
        expect(await told()).toEqual(["t:0.1:failed", "t:0.2:good"]);
        await one.set("job_tree_state = 'exited'", "t:0.2:background");
        await catalog.markToolsSandboxCallsTold(one.id, one.lifetimeId, "0.10", "0.10");
        expect(await told()).toEqual(["t:0.10:newer", "t:0.1:failed", "t:0.2:background", "t:0.2:cut", "t:0.2:good"].sort());
        await catalog.markToolsSandboxCallsTold(one.id, one.lifetimeId, "1.1", "1.1");
        expect(await told()).toContain("t:1.0:epoch");
        expect(await told()).not.toContain("portal:commit");
    });
});

it("a session that was deleted and restored with the same ID: the save of an old turn says nothing about the new turns", TIMEOUT, async () => {
    await withStore(async ({ session, catalog, query }) => {
        const before = await session();
        await before.run({ callId: "t:0.20:old", turn: 20 });
        await catalog.softDeleteSession(before.id);
        const now = await session({ id: before.id });
        expect(now.lifetimeId).not.toBe(before.lifetimeId);
        await now.run({ callId: "t:0.1:new", turn: 1 });
        // The Worker of turn 20 stood still after its save, and goes on now.
        await catalog.markToolsSandboxCallsTold(before.id, before.lifetimeId, "0.20", "0.20");
        const told = () => query("SELECT call_id, told_at IS NOT NULL AS told FROM $S.managed_tool_calls WHERE session_id = $1 AND lifetime_id = $2", [now.id, now.lifetimeId]);
        expect(await told()).toEqual([{ call_id: "t:0.1:new", told: false }]);
        expect(await catalog.markToolsSandboxCallsTold(now.id, now.lifetimeId, "0.1", "0.1")).toBe(1);
    });
});

it("a read of the portal gives the same answer for one day, then says that it is no longer kept, and its row goes 7 days after that. A change by a person and a command stay", TIMEOUT, async () => {
    await withStore(async ({ x, session, empty }) => {
        const one = await session(), read = () => one.run({ role: "control", callId: "portal:status", executionClass: "read" });
        for (let time = 0; time < 2; time += 1) expect(await read()).toMatchObject({ result: "output of portal:status", exitCode: 0 });
        await one.run({ role: "control", callId: "portal:put-back" });
        await one.run({ callId: "t:0.1:command" });
        await one.set("told_at = now()", "t:0.1:command");
        const all = ["portal:put-back", "portal:status", "t:0.1:command"], rows = async () => (await one.rows()).map((row) => row.call_id).sort();
        await one.set("updated_at = now() - interval '6 days', told_at = told_at - interval '6 days'");
        expect([await empty(), await one.full(), await rows()]).toEqual([3, [], all]);
        await expect(read()).rejects.toMatchObject({ code: "OUTPUT_EXPIRED", message: DONE });
        await one.set("updated_at = now() - interval '400 days', told_at = told_at - interval '400 days'");
        expect(await empty()).toBe(0);
        await one.set("content_removed_at = now() - interval '7 days'");
        expect([await empty(), await rows()]).toEqual([1, ["portal:put-back", "t:0.1:command"]]);
        expect([await empty(), x.sent.filter((id) => id === "portal:status").length]).toEqual([0, 1]);
        // The row is gone, so the same ID goes to the sandbox once more. A look changes nothing. The change of the person still runs only once.
        expect([(await read()).result, x.sent.filter((id) => id === "portal:status").length]).toEqual(["output of portal:status", 2]);
        await expect(one.run({ role: "control", callId: "portal:put-back" })).rejects.toMatchObject({ code: "OUTPUT_EXPIRED" });
        expect(x.sent.filter((id) => id === "portal:put-back").length).toBe(1);
    });
});

it("a deleted session: the rows of finished commands go in the next pass, an open one when its end is proven", TIMEOUT, async () => {
    await withStore(async ({ session, catalog, empty, pass }) => {
        const one = await session(), other = await session();
        await other.run();
        for (const callId of ["t:0.1:done", "t:0.1:open", "t:0.1:long"]) await one.run({ callId });
        await one.run({ role: "control", callId: "portal:commit" });
        await one.set("status = 'pending', job_tree_state = 'running', outcome = NULL", "t:0.1:open");
        await one.set("output_handle = 'long-1'", "t:0.1:long");
        await catalog.softDeleteSession(one.id);
        // Nobody can read the long output any more.
        expect([await empty(), (await one.rows()).map((row) => row.call_id)]).toEqual([6, ["t:0.1:open"]]);
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await empty(), await one.rows(), (await other.full()).length]).toEqual([2, [], 1]);
    });
});

it("a session whose sandbox ended before: its rows go with its delete, too", TIMEOUT, async () => {
    await withStore(async ({ session, catalog, empty, query }) => {
        for (const remove of [(id) => catalog.softDeleteSession(id), (id) => query("DELETE FROM $S.sessions WHERE session_id = $1", [id])]) {
            const one = await session();
            await one.run();
            await query("UPDATE $S.session_sandbox_bindings SET membership_state = 'detached' WHERE session_id = $1", [one.id]);
            expect(await empty()).toBe(0);
            await remove(one.id);
            expect([await empty(), await one.rows()]).toEqual([2, []]);
        }
    });
});

it("a read of the portal that its machine took with it goes with its session", TIMEOUT, async () => {
    await withStore(async ({ session, catalog, pass, empty }) => {
        const one = await session();
        await one.run({ role: "control", callId: "portal:commit" });
        await one.set("role = 'control', execution_class = 'read', status = 'pending', job_tree_state = 'running', outcome = NULL");
        await catalog.softDeleteSession(one.id);
        for (let round = 0; round < 3; round += 1) await pass();
        expect([await empty(), await one.rows()]).toEqual([2, []]);
    });
});

it("a call without a turn whose machine was away for longer than a week: its day begins when its end is proven, and the same request does nothing a second time", TIMEOUT, async () => {
    await withStore(async ({ x, session, catalog, pass, empty }) => {
        for (const cancelled of [false, true]) {
            const one = await session(), read = () => one.run({ role: "control", callId: "portal:look", executionClass: "read" });
            await read();
            await one.run({ callId: "step:script", turnId: null });
            await one.set(`status = 'pending', job_tree_state = 'running', outcome = NULL, updated_at = now() - interval '9 days', cancel_requested_at = ${cancelled ? "now() - interval '9 days'" : "NULL"}`);
            const { version, ownerId } = await catalog.getToolsSandbox(one.sandboxId);
            await catalog.requestToolsSandboxComputeStop({ sandboxId: one.sandboxId, expectedVersion: version, ownerId });
            x.lookup = async () => { throw new Error("the machine is away"); };
            for (let round = 0; round < 3; round += 1) await pass();
            const rows = await one.rows(), status = cancelled ? "cancelled" : "failed";
            expect(rows.map((row) => [row.status, row.job_tree_state, row.content_removed_at])).toEqual([[status, "exited", null], [status, "exited", null]]);
            // The idle stop reads `updated_at`, so the release did not touch it.
            expect(rows.every((row) => Date.now() - row.updated_at > 8 * DAY * 1_000)).toBe(true);
            expect([await empty(), (await one.full()).length]).toEqual([0, 2]);
            const sent = x.sent.length, words = cancelled ? CANCELLED : CALL_GAVE_NO_RESULT;
            await expect(read()).rejects.toMatchObject({ message: words });
            // A day later both lose their content, and the look goes a week after that. Its words stay the same.
            await one.set("told_at = told_at - interval '25 hours'");
            expect([await empty(), (await one.full()).length, (await one.rows()).length]).toEqual([2, 0, 2]);
            await expect(read()).rejects.toMatchObject({ message: words });
            await one.set("content_removed_at = now() - interval '167 hours'");
            expect(await empty()).toBe(0);
            await one.set("content_removed_at = now() - interval '169 hours'");
            expect([await empty(), (await one.rows()).map((row) => row.call_id)]).toEqual([1, ["step:script"]]);
            expect(x.sent.length).toBe(sent);
        }
    });
});

it("the update marks the rows of sessions that are deleted already, and can run again", TIMEOUT, async () => {
    await withStore(async ({ session, catalog, empty, query }) => {
        const [gone, purged, here, old] = [await session(), await session(), await session(), await session()];
        for (const one of [gone, purged, here, old]) await one.run();
        for (const { id } of [gone, old]) await catalog.softDeleteSession(id);
        await query("DELETE FROM $S.sessions WHERE session_id = $1", [purged.id]);
        // Made again with the same ID before the update. The commands of its first life belong to a deleted session.
        const again = await session({ id: old.id });
        await again.run({ callId: "t:0.1:again" });
        // A step of a Workflow that the release of its machine ended today. The older version did not write down when.
        await here.run({ callId: "step:script", turnId: null });
        await here.set("updated_at = now() - interval '9 days'", "step:script");
        await query("UPDATE $S.managed_tool_calls SET told_at = NULL");
        for (let time = 0; time < 2; time += 1) for (const step of toolsSandboxEmptyCallsMigration(getEnv().cmsSchema)) await catalog.pool.query(step);
        expect([await empty(), await gone.rows(), await purged.rows(), (await here.full()).length - 1, await again.full(), (await again.rows()).length]).toEqual([6, [], [], 1, ["t:0.1:again"], 1]);
        await here.set("told_at = told_at - interval '25 hours'", "step:script");
        expect([await empty(), (await here.full()).length]).toEqual([1, 1]);
    });
});

it("one step takes at most 500 rows, and waits for no row that somebody holds", TIMEOUT, async () => {
    await withStore(async ({ oldCommand, empty, query, catalog }) => {
        const one = await oldCommand(), [{ call_id: first, ...row }] = await one.rows();
        const columns = Object.keys(row).filter((name) => !["created_at"].includes(name)).join(", ");
        await query(`INSERT INTO $S.managed_tool_calls (call_id, ${columns}) SELECT 'copy:' || n, ${columns} FROM $S.managed_tool_calls, generate_series(1, 600) n WHERE call_id = $1`, [first]);
        const holder = await catalog.pool.connect();
        try {
            await holder.query("BEGIN");
            await holder.query(`SELECT 1 FROM "${getEnv().cmsSchema}".managed_tool_calls WHERE call_id = 'copy:7' FOR UPDATE`);
            expect([await empty(), await empty(), await empty()]).toEqual([500, 100, 0]);
            expect(await one.full()).toEqual(["copy:7"]);
            // The same for the delete.
            await query("UPDATE $S.managed_tool_calls SET told_at = '-infinity' WHERE call_id <> 'copy:7'");
            expect([await empty(), await empty(), await empty()]).toEqual([500, 100, 0]);
            expect((await one.rows()).map((left) => left.call_id)).toEqual(["copy:7"]);
        } finally {
            await holder.query("ROLLBACK");
            holder.release();
        }
    });
});

it("a stopped change of a person whose end nobody can prove yet: its day begins with the proof, not with the Stop", TIMEOUT, async () => {
    await withStore(async ({ session, catalog, empty }) => {
        const one = await session(), key = { ...one, role: "control", callId: "portal:commit" };
        await one.run({ role: "control", callId: "portal:commit" });
        await one.set("status = 'pending', job_tree_state = 'running', outcome = NULL, updated_at = now() - interval '3 days', cancel_requested_at = now() - interval '3 days'");
        // The Cleanup pass closes it for the portal without a proof (rowWithoutEnd).
        await catalog.completeManagedToolCall({ ...key, executionClass: "write", status: "cancelled", jobTreeState: "unknown", outcome: { end: "noResult", error: CALL_WAS_CUT }, noActivity: true });
        expect((await one.rows())[0]).toMatchObject({ status: "cancelled", told_at: null });
        await one.set("updated_at = now() - interval '3 days'");
        expect(await empty()).toBe(0);
        await catalog.updateManagedToolCallJobTreeState(key, "exited");
        expect([await empty(), (await one.full()).length]).toEqual([0, 1]);
        await one.set("updated_at = now() - interval '25 hours'");
        expect([await empty(), (await one.full()).length]).toEqual([1, 0]);
    });
    // The same close with a proof: the day begins now, although the last activity is old. The past of a deleted session stays.
    await withStore(async ({ session, catalog, empty }) => {
        for (const [told, left] of [[null, 1], ["-infinity", 0]]) {
            const one = await session();
            await one.run({ role: "control", callId: "portal:commit" });
            await one.set(`status = 'pending', job_tree_state = 'running', outcome = NULL, updated_at = now() - interval '3 days', told_at = ${told ? `'${told}'` : "NULL"}`);
            await catalog.completeManagedToolCall({ ...one, role: "control", callId: "portal:commit", executionClass: "write", status: "cancelled", jobTreeState: "exited", outcome: { end: "noResult", error: CALL_WAS_CUT }, noActivity: true });
            await empty();
            expect((await one.full()).length).toBe(left);
        }
    });
});

it("many old rows that somebody still needs hold no younger one back", TIMEOUT, async () => {
    await withStore(async ({ oldCommand, empty, query }) => {
        const one = await oldCommand(), [{ call_id: first, original_allocation_id: machine, ...row }] = await one.rows();
        const columns = Object.keys(row).filter((name) => !["created_at", "told_at", "output_handle"].includes(name)).join(", ");
        // 20,000 commands of last month with a long output that the agent can still read, all older than the one that can go.
        await query("UPDATE $S.tools_sandboxes SET allocation_id = $2 WHERE sandbox_id = $1", [one.sandboxId, machine]);
        await query(`INSERT INTO $S.managed_tool_calls (call_id, original_allocation_id, told_at, output_handle, ${columns}) SELECT 'long:' || n, $2, now() - interval '30 days', 'long', ${columns} FROM $S.managed_tool_calls, generate_series(1, 20000) n WHERE call_id = $1`, [first, machine]);
        expect([await empty(), (await one.full()).length, (await one.full()).includes(first)]).toEqual([1, 20_000, false]);
        // They go when the machine is gone.
        await query("UPDATE $S.tools_sandboxes SET allocation_id = NULL WHERE sandbox_id = $1", [one.sandboxId]);
        expect(await empty()).toBe(500);
    });
});

it("each pass finds a few rows among many through its indexes, by their time, and reads no other row", TIMEOUT, async () => {
    await withStore(async ({ oldCommand, empty, query, catalog }) => {
        const one = await oldCommand(), [{ call_id: first, ...row }] = await one.rows();
        const columns = Object.keys(row).filter((name) => !["created_at", "told_at"].includes(name)).join(", ");
        // 20,000 commands of today, and as many that no saved conversation knows.
        await query(`INSERT INTO $S.managed_tool_calls (call_id, told_at, ${columns}) SELECT 'copy:' || n, CASE WHEN n % 2 = 0 THEN now() END, ${columns} FROM $S.managed_tool_calls, generate_series(1, 40000) n WHERE call_id = $1`, [first]);
        await query(`UPDATE $S.managed_tool_calls SET role = 'control', execution_class = 'read', turn_id = NULL, told_at = NULL, updated_at = now() WHERE call_id LIKE 'copy:%' AND substr(call_id, 6)::int <= 10000`);
        // 10,000 emptied commands that stay, 5,000 emptied reads of this week, and one of last week.
        await query("UPDATE $S.managed_tool_calls SET content_removed_at = now() WHERE call_id LIKE 'copy:%' AND (substr(call_id, 6)::int <= 5000 OR substr(call_id, 6)::int > 30000)");
        await query("UPDATE $S.managed_tool_calls SET content_removed_at = now() - interval '8 days' WHERE call_id = 'copy:1'");
        await query("ANALYZE $S.managed_tool_calls");
        const asked = [];
        const connect = catalog.pool.connect.bind(catalog.pool);
        catalog.pool.connect = async () => {
            const client = await connect(), ask = client.query;
            client.query = function (...args) { if (/due AS MATERIALIZED/.test(String(args[0]))) asked.push(args); return ask.apply(this, args); };
            const release = client.release.bind(client);
            client.release = (...args) => { client.query = ask; return release(...args); };
            return client;
        };
        expect(await empty()).toBe(2);
        catalog.pool.connect = connect;
        const names = ["idx_managed_tool_calls_to_empty", "idx_managed_tool_calls_to_delete"];
        expect(asked.length).toBe(names.length);
        for (const [at, [sql, params]] of asked.entries()) {
            const [{ "QUERY PLAN": [{ Plan: root }] }] = await query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
            const nodes = [], walk = (node) => { nodes.push(node); node.Plans?.forEach(walk); };
            walk(root);
            const [scan, ...others] = nodes.filter((node) => node["Relation Name"] === "managed_tool_calls" && /Scan/.test(node["Node Type"]) && node["Index Name"] !== "managed_tool_calls_pkey");
            expect([scan["Index Name"], others]).toEqual([names[at], []]);
            // The time is the condition of the index, not a filter over all of its rows.
            expect(scan["Index Cond"]).toMatch(/(updated_at|content_removed_at).*<= \(?now\(\)/s);
        }
    });
});

it("the setting: whole hours, at least 2, else one day", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
        expect([[undefined, undefined], [undefined, "48"], [2, "48"], [undefined, ""]].map((given) => resolveToolsSandboxCallRetentionHours(...given))).toEqual([24, 48, 2, 24]);
        expect(warn).not.toHaveBeenCalled();
        expect(["1", "0", "-5", "1e3", "1.5", "a day"].map((given) => resolveToolsSandboxCallRetentionHours(undefined, given))).toEqual(Array(6).fill(24));
        expect(warn).toHaveBeenCalledTimes(6);
    } finally { warn.mockRestore(); }
});
