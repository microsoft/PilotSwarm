/**
 * Starts that do not end well, on real PostgreSQL 16: refused for good, taken over by another attempt, or without an end because the
 * process died. A provider can know the allocation of each of them, so only the normal stop with its release gives one up.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxStart.tla
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { ToolsSandboxCleanupProcessor, ToolsSandboxDispatcher, ToolsSandboxProviderError, ToolsSandboxProviderRegistry, PgSessionCatalog, buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest, computeToolsSandboxInputHash } from "../../dist/index.js";
import { createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../dist/tools-sandbox-journal.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 60_000 };
const SOON = { timeout: 20_000, interval: 50 };
const OWNER = { provider: "dev", subject: "alice" };
const TOOLS = [{ name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } }];
const CATALOG = { ref: buildToolsSandboxCatalogRef("linux", "r1", "v2"), digest: computeToolsSandboxCatalogDigest(TOOLS), tools: TOOLS };
const failure = (code, retryable = false) => new ToolsSandboxProviderError({ code, retryable, message: `The provider says ${code}.` });
const gate = () => { let open; const passed = new Promise(resolve => { open = resolve; }); return { open, passed }; };

/** A provider that keeps a record of each allocation until it gets the release, as one with real pods does. `x.start(request)` can wait or refuse. */
async function withStarts({ shared }, body) {
    const catalog = await PgSessionCatalog.create(getEnv().store, getEnv().cmsSchema);
    await catalog.initialize();
    const query = async (sql, args = []) => (await catalog.pool.query(sql.replaceAll("$S", `"${getEnv().cmsSchema}"`), args)).rows;
    /** Allocation -> "kept" (a record without a pod), "runs" or "closed". */
    const records = new Map();
    const epochs = new Map();
    const x = { start: async () => {}, answer: async () => {}, minutes: 0 };
    const provider = {
        id: "with-records",
        listProfiles: async () => [{ profileId: "linux", revision: "r1", label: "Linux", accessSummary: "isolated", modes: ["shared", "dedicated"], available: true, programs: ["bash"], supportsBackground: true }],
        acquire: async request => {
            const { binding: { allocationId }, member: { sessionId, role, leaseEpoch } } = request;
            if (request.intent !== "reconcile" && !records.has(allocationId)) records.set(allocationId, "kept");
            await x.start(request);
            const channel = `${allocationId} ${sessionId} ${role}`;
            if ((epochs.get(channel) ?? 0) > leaseEpoch) throw failure("STALE_EPOCH");
            if (records.get(allocationId) === "closed") throw failure("ALLOCATION_LOST");
            epochs.set(channel, leaseEpoch);
            records.set(allocationId, "runs");
            await x.answer(request);
            return { kind: "managed", startId: `start-${allocationId}`, workspaceRevision: request.workspace?.revision ?? null, catalogDigest: request.catalog.digest, sandbox: {
                invoke: async ({ callId, ref }) => ({ callId, ref, result: { ran: allocationId }, exitCode: 0, jobTreeState: "exited" }),
                lookup: async () => ({ status: "notStarted" }), cancel: async () => ({ accepted: true }), readOutput: async () => ({ data: "", eof: true }) } };
        },
        releaseSession: async () => {}, stop: async ({ binding }) => { records.set(binding.allocationId, "closed"); }, release: async () => {},
    };
    const cleanup = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, listLocalProviderIds: () => [provider.id], now: () => new Date(Date.now() + x.minutes * 60_000) });
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const processOf = ownerId => new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority: createCmsToolsSandboxAuthorityStore(catalog), journal: createCmsManagedToolCallJournalStore(catalog),
        writerLeases: createCmsCheckoutWriterLeaseStore(catalog), ownerId, releaseStoppedSandbox: sandboxId => { cleanup.processOnce({ sandboxId, limit: 1 }).catch(() => {}); } });
    let sharedId;
    if (shared) {
        const { sandbox } = await catalog.reserveSharedToolsSandbox({ owner: OWNER, requestKey: randomUUID(), inputHash: computeToolsSandboxInputHash("create", {}), name: "starts", providerId: provider.id, profileId: "linux", profileRevision: "r1" });
        ({ sandboxId: sharedId } = await catalog.completeSharedToolsSandboxRetention({ sandboxId: sandbox.sandboxId, workspaceRef: "ws", workspaceRevision: "w1" }));
    }
    const session = async () => {
        const id = randomUUID();
        await catalog.createSession(id, { owner: OWNER, ...(shared ? { toolsSandbox: { kind: "shared", sandboxId: sharedId } }
            : { toolsSandbox: { kind: "dedicated", profileId: "linux" }, resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "linux", profileRevision: "r1" } }) });
        const { sandboxId } = await catalog.requireSessionSandboxBinding(id);
        const worker = processOf(`worker-${id}`);
        const workspace = { workspaceRef: "ws", revision: "w1", workingDirectory: { folder: "work", relativePath: "" }, folders: [{ name: "work", sourceRef: "src", checkoutRef: `chk:${id}`, readOnly: false, required: true }] };
        return { id, state: async () => { const { computeState, allocationId } = await catalog.getToolsSandbox(sandboxId); return [computeState, allocationId]; },
            run: ({ by = worker, role = "agent", definitions } = {}) => { const callId = randomUUID(); return by.invoke({ sessionId: id, role, callId, turnId: role === "agent" ? "0.1" : null, sourceCallId: callId, name: "bash",
                arguments: { command: "true" }, executionClass: "write", catalog: CATALOG, workspace, definitions }); } };
    };
    try { await body({ x, records, session, query, processOf, pool: catalog.pool, pass: async minutes => { x.minutes = minutes; await cleanup.processOnce(); } }); } finally { await catalog.close(); }
}
const states = records => [...records.values()];
const KINDS = [["Dedicated", false], ["Shared", true]];

it.each(KINDS)("%s: a start that the provider refuses for good ends with a release, and the next command starts the next pod without a note about a stop", TIMEOUT, async (_kind, shared) => {
    await withStarts({ shared }, async ({ x, records, session }) => {
        const one = await session();
        x.start = async () => { throw failure("PROFILE_UNAVAILABLE"); };
        await expect(one.run()).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE" });
        await vi.waitFor(async () => expect([await one.state(), states(records)]).toEqual([["stopped", null], ["closed"]]), SOON);
        x.start = async () => {};
        const result = await one.run();
        expect([result.exitCode, result.sandboxNote, states(records)]).toEqual([0, undefined, ["closed", "runs"]]);
    });
});

it("a start that waited for room and is refused for good later ends with a release too", TIMEOUT, async () => {
    await withStarts({ shared: false }, async ({ x, records, session }) => {
        const one = await session();
        x.start = async () => { throw failure("PROVIDER_UNAVAILABLE", true); };
        await expect(one.run()).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
        expect([(await one.state())[0], states(records)]).toEqual(["starting", ["kept"]]);
        x.start = async () => { throw failure("PROFILE_UNAVAILABLE"); };
        await expect(one.run()).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE" });
        await vi.waitFor(async () => expect([await one.state(), states(records)]).toEqual([["stopped", null], ["closed"]]), SOON);
    });
});

it.each(KINDS)("%s: a late attempt changes nothing when another one took the start over", TIMEOUT, async (_kind, shared) => {
    await withStarts({ shared }, async ({ x, records, session, processOf }) => {
        const one = await session();
        const [reachesProvider, answers] = [gate(), gate()];
        x.start = async ({ member }) => { if (member.leaseEpoch === 1) await reachesProvider.passed; };
        x.answer = async () => { await answers.passed; };
        const late = one.run({ by: processOf("portal-1"), role: "control" }).catch(error => error);
        await vi.waitFor(() => expect(states(records)).toEqual(["kept"]), SOON);
        const newer = one.run({ by: processOf("portal-2"), role: "control" });
        await vi.waitFor(() => expect(states(records)).toEqual(["runs"]), SOON);
        const [allocationId] = records.keys();
        reachesProvider.open();
        expect(await late).toMatchObject({ code: "STALE_EPOCH" });
        expect(await one.state()).toEqual(["starting", allocationId]);
        answers.open();
        expect((await newer).result).toEqual({ ran: allocationId });
        expect([await one.state(), states(records)]).toEqual([["running", allocationId], ["runs"]]);
    });
});

it.each([["the pod still answers", false], ["the provider closed it", true]])("Shared: the start of one session fails for good while another one starts the same pod: that one waits, and gets the next pod (%s)", TIMEOUT, async (_how, closed) => {
    await withStarts({ shared: true }, async ({ x, records, session }) => {
        const [refused, other] = [await session(), await session()];
        const [refuses, goesOn] = [gate(), gate()];
        x.start = async ({ member }) => {
            if (states(records).length > 1) return;
            if (member.sessionId === refused.id) { await refuses.passed; throw failure("PROFILE_UNAVAILABLE"); }
            if (closed) await goesOn.passed;
        };
        x.answer = async () => { await goesOn.passed; };
        const first = refused.run().catch(error => error);
        await vi.waitFor(() => expect(states(records)).toEqual(["kept"]), SOON);
        const second = other.run();
        await vi.waitFor(async () => expect([(await other.state())[0], states(records)]).toEqual(["starting", [closed ? "kept" : "runs"]]), SOON);
        refuses.open();
        expect(await first).toMatchObject({ code: "PROFILE_UNAVAILABLE" });
        await vi.waitFor(() => expect(states(records)).toEqual(["closed"]), SOON);
        goesOn.open();
        const [, next] = [await second, [...records.keys()].at(-1)];
        expect([(await second).result, states(records), await other.state()]).toEqual([{ ran: next }, ["closed", "runs"], ["running", next]]);
    });
});

it("Shared: the pod of a slow start was given up, and another session runs the next one: the slow session goes on there", TIMEOUT, async () => {
    await withStarts({ shared: true }, async ({ x, records, session }) => {
        const [refused, slow] = [await session(), await session()];
        const answers = gate();
        let first = true;
        x.start = async ({ member }) => { if (first && member.sessionId === refused.id) { first = false; throw failure("PROFILE_UNAVAILABLE"); } };
        x.answer = async ({ member }) => { if (member.sessionId === slow.id) await answers.passed; };
        const second = slow.run();
        await vi.waitFor(() => expect(states(records)).toEqual(["runs"]), SOON);
        await expect(refused.run()).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE" });
        const { result: next } = await refused.run();
        expect(states(records)).toEqual(["closed", "runs"]);
        answers.open();
        expect((await second).result).toEqual(next);
        expect(states(records)).toEqual(["closed", "runs"]);
    });
});

it("the tools of a start are refused once and read again: the second try keeps the pod", TIMEOUT, async () => {
    await withStarts({ shared: false }, async ({ x, records, session }) => {
        const one = await session();
        x.start = async () => { throw failure("PROFILE_UNAVAILABLE"); };
        await expect(one.run()).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE" });
        await vi.waitFor(() => expect(states(records)).toEqual(["closed"]), SOON);
        x.start = async () => {};
        let reads = 0;
        const of = async () => { if (++reads === 1) throw failure("CATALOG_MISMATCH"); return { catalog: CATALOG, effectiveGrantsHash: null, classOf: () => "write" }; };
        const { result } = await one.run({ definitions: { profileRevision: "r0", digest: "none", of } });
        expect([result.ran, states(records)]).toEqual([[...records.keys()][1], ["closed", "runs"]]);
    });
});

/** A start whose process died two hours ago, with its pod. */
async function deadStart({ x, records, query, session }) {
    const one = await session();
    x.answer = () => new Promise(() => {});
    void one.run().catch(() => {});
    await vi.waitFor(() => expect(states(records)).toEqual(["runs"]), SOON);
    await query("UPDATE $S.tools_sandboxes SET last_activity_at = now() - interval '2 hours', updated_at = now() - interval '2 hours'");
    await query("UPDATE $S.session_sandbox_bindings SET updated_at = now() - interval '2 hours'");
    return one;
}

it("Shared: a session that only joins is no question for the start, so an old start still ends", TIMEOUT, async () => {
    await withStarts({ shared: true }, async stack => {
        const one = await deadStart(stack);
        await stack.session();
        await stack.pass(1);
        await vi.waitFor(async () => expect([await one.state(), states(stack.records)]).toEqual([["stopped", null], ["closed"]]), SOON);
    });
});

it.each(KINDS)("%s: the pass reads an old start, and somebody asks for it again before the pass has the lock: it goes on", TIMEOUT, async (_kind, shared) => {
    await withStarts({ shared }, async stack => {
        const { x, pool, session, processOf, pass } = stack;
        const one = await deadStart(stack);
        const other = shared ? await session() : { run: () => one.run({ by: processOf("portal"), role: "control" }) };
        if (shared) await stack.query("UPDATE $S.session_sandbox_bindings SET updated_at = now() - interval '2 hours'");
        if (shared) await stack.query("UPDATE $S.tools_sandboxes SET updated_at = now() - interval '2 hours'");
        // The query of the pass has read the row, and waits for this lock before it locks the row.
        const key = 5_700_057;
        const holder = new pg.Client({ connectionString: getEnv().store });
        await holder.connect();
        await holder.query("SELECT pg_advisory_lock($1)", [key]);
        const connect = pool.connect.bind(pool);
        vi.spyOn(pool, "connect").mockImplementation(async (...args) => {
            const client = await connect(...args);
            if (args.length > 0 || !client) return client;
            const send = client.query.bind(client);
            client.query = (sql, ...rest) => send(typeof sql === "string" && sql.includes("FOR UPDATE OF sb SKIP LOCKED")
                ? sql.replace("AND sb.allocation_id IS NOT NULL", `AND sb.allocation_id IS NOT NULL AND (SELECT pg_advisory_xact_lock_shared(${key})) IS NOT NULL`) : sql, ...rest);
            return client;
        });
        const passes = pass(0);
        try {
            await vi.waitFor(async () => expect((await holder.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND NOT granted", [key])).rows).toHaveLength(1), SOON);
            x.start = async () => { throw failure("PROVIDER_UNAVAILABLE", true); };
            await expect(other.run()).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
        } finally {
            await holder.end();
        }
        await passes;
        expect((await one.state())[0]).toBe("starting");
        // Without the question the same pass takes it.
        await pass(61);
        await vi.waitFor(async () => expect((await one.state())[0]).toBe("stopped"), SOON);
    });
});

it.each(KINDS)("%s: a start whose process died ends with a release after an hour without a sign, whatever the profile says about idle time", TIMEOUT, async (_kind, shared) => {
    await withStarts({ shared }, async ({ x, records, session, query, processOf, pass }) => {
        const one = await session();
        x.answer = () => new Promise(() => {});
        void one.run().catch(() => {});
        await vi.waitFor(() => expect(states(records)).toEqual(["runs"]), SOON);
        await pass(59);
        expect([(await one.state())[0], states(records)]).toEqual(["starting", ["runs"]]);
        // Somebody asks for it again: it can wait for room.
        await query("UPDATE $S.tools_sandboxes SET last_activity_at = now() - interval '2 hours', updated_at = now() - interval '2 hours'");
        x.start = async () => { throw failure("PROVIDER_UNAVAILABLE", true); };
        await expect(one.run({ by: processOf("worker-2") })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
        await pass(59);
        expect((await one.state())[0]).toBe("starting");
        await pass(61);
        await vi.waitFor(async () => expect([await one.state(), states(records)]).toEqual([["stopped", null], ["closed"]]), SOON);
    });
});
