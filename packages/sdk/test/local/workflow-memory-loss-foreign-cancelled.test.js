/**
 * Issue #433 (review P-5b of #382): the Workflow memory-loss fence must record
 * `session_lost` when a decided continued visit's commit hits
 * `foreign_cancelled_winner` (alreadyCommitted: true, published: false), and
 * must record nothing for a same-turnKey adoption of a real winner or an
 * undecided visit.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerActivities } from "../../src/session-proxy.ts";
import { ManagedSession } from "../../src/managed-session.ts";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { managedSessionFence } from "../helpers/managed-session-fence.mjs";
import { makeSessionLayout } from "../helpers/snapshot-conformance.js";

const { SqliteProvider } = createRequire(import.meta.url)("duroxide");

const NX1 = "nx-1111111111111111111111111111111111111111";
const NX2 = "nx-2222222222222222222222222222222222222222";
const promptId = nx => `workflow:wf-1:run-1:agent:${nx}`;

const roots = [];
afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function appendEvent(stateDir, sessionId, line) {
    fs.appendFileSync(path.join(stateDir, sessionId, "events.jsonl"), `${JSON.stringify({ line })}\n`);
}

function twoWorkerStores() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-issue433-"));
    roots.push(root);
    const storeDir = path.join(root, "store");
    const dirA = path.join(root, "worker-a");
    const dirB = path.join(root, "worker-b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    return {
        dirA,
        dirB,
        storeA: new FilesystemSessionStore(storeDir, dirA),
        storeB: new FilesystemSessionStore(storeDir, dirB),
    };
}

async function makeWorkflowForeignWinnerHarness({ sessionId, visit, turn }) {
    const { dirA, dirB, storeA, storeB } = twoWorkerStores();
    const lost = [];
    const turnEnds = [];
    const fence = {
        visit,
        nodeState: "pending",
        lost,
        store: {
            readWorkflowLineage: async sid => ({
                sessionId: sid,
                level: 2,
                agentRoot: {
                    childSessionId: sessionId,
                    nodeExecutionId: visit.nodeExecutionId,
                    workflowSessionId: "wf-1",
                    controllingSessionId: "parent",
                    distance: 0,
                },
            }),
            readNodeExecution: async () => ({
                nodeType: "agent",
                runId: "run-1",
                nodeId: "talk",
                nodeExecutionId: visit.nodeExecutionId,
            }),
            readRun: async () => ({ runId: "run-1", mode: "live", workflowSessionId: "wf-1" }),
            readAgentToolLimit: async () => null,
            readAgentRequiredTools: async () => [],
            readAgentMissingTools: async () => [],
            readTurnVisit: async () => fence.visit,
            readNodeStateAfterWriters: async () => fence.nodeState,
            readControlRequestIds: async (_sid, seqs) => new Map(seqs.map(seq => [seq, null])),
            recordStopNotForTurn: async () => ({ recorded: true }),
            recordAgentCycleMemoryLost: async record => {
                lost.push(record);
                return { recorded: true };
            },
            completeAgentNode: async ({ childSessionId, operationId, nodeExecutionId }) => {
                const targetNx = nodeExecutionId ?? fence.visit.nodeExecutionId;
                fence.nodeState = "completed";
                return {
                    kind: "accepted",
                    replayed: false,
                    controllerInstanceId: "session-wf-1",
                    receipt: {
                        nodeExecutionId: targetNx,
                        workflowSessionId: "wf-1",
                        runId: "run-1",
                        stateId: "talk",
                        childSessionId,
                        operationId,
                        kind: "result",
                        outcome: "again",
                        resultSha256: "0".repeat(64),
                        decidedAt: new Date().toISOString(),
                    },
                };
            },
        },
    };

    const handlers = {};
    const runtime = { registerActivity(name, handler) { handlers[name] = handler; } };
    const session = {
        ...managedSessionFence(ManagedSession),
        abort: vi.fn(),
        runTurn: vi.fn(async (_prompt, opts) => await turn(opts, { dirA, dirB, storeA, storeB, fence })),
    };
    const sessionManager = {
        withRunTurnLock: vi.fn(async (_sid, _op, fn) => await fn()),
        getOrCreate: vi.fn(async sid => {
            if (!fs.existsSync(path.join(dirA, sid, "workspace.yaml"))) {
                makeSessionLayout(dirA, sid);
            }
            return session;
        }),
        getModelSummary: vi.fn(() => undefined),
        getWorkspaceProvider: vi.fn(() => null),
        getFeatureFlagCache: vi.fn(() => null),
        invalidateWarmSession: vi.fn(async () => {}),
        resetSessionState: vi.fn(async () => {}),
        dehydrate: vi.fn(async () => {}),
        hydrate: vi.fn(async () => {}),
        needsHydration: vi.fn(async () => false),
        getSessionStateDir: vi.fn(() => dirA),
        dropWarmSession: vi.fn(async () => {}),
    };
    const recordedEvents = [];
    const catalog = {
        getSession: vi.fn(async sid => ({ sessionId: sid, owner: null })),
        recordEvents: vi.fn(async (_sid, events) => { recordedEvents.push(...events); }),
        getSessionEventsBefore: vi.fn(async () => []),
        upsertSessionMetricSummary: vi.fn(async () => {}),
        updateSession: vi.fn(async () => {}),
        workflowStore: () => fence.store,
        turnStart: vi.fn(async () => ({ stopped: false, controls: [] })),
        completeTurnWriteback: vi.fn(async () => true),
        turnEnd: vi.fn(async (...args) => {
            turnEnds.push(args);
            return { stopped: false, late: [] };
        }),
    };

    const provider = await SqliteProvider.inMemory();
    registerActivities(runtime, sessionManager, storeA, undefined, catalog, provider,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1");

    const traces = { info: [], warn: [] };
    const activityCtx = {
        traceInfo: msg => traces.info.push(msg),
        traceWarn: msg => traces.warn.push(msg),
        isCancelled: () => false,
    };

    return {
        fence,
        recordedEvents,
        turnEnds,
        traces,
        runTurn: inputOverrides => handlers.runTurnV5(activityCtx, {
            sessionId,
            prompt: "continue work",
            config: {},
            turnIndex: 0,
            ...inputOverrides,
        }),
    };
}

async function commitCompetingAttempt({ storeB, dirB, sessionId, baseVersion, turnKey, result, eventLine }) {
    await storeB.hydrateSnapshot(sessionId);
    appendEvent(dirB, sessionId, eventLine);
    fs.writeFileSync(
        path.join(dirB, sessionId, ".ps-turn-commit.json"),
        JSON.stringify({ turnKey, result }),
    );
    await storeB.commitSnapshot(sessionId, { baseVersion, turnKey });
}

describe("Workflow memory-loss fence with foreign_cancelled_winner (issue #433)", () => {
    it("direct prompt decided this turn records exactly one session_lost when an older build's cancelled attempt won the commit", async () => {
        const sessionId = `wf-fcw-direct-${randomUUID()}`;
        let call = 0;
        const h = await makeWorkflowForeignWinnerHarness({
            sessionId,
            visit: { nodeExecutionId: NX2, open: true, inherited: false },
            turn: async (opts, { dirA, dirB, storeB }) => {
                call += 1;
                appendEvent(dirA, sessionId, `turn-${call}`);
                if (call === 2) {
                    const completed = JSON.parse(await opts.controlToolBridge.completeWorkflowNode({
                        node_execution_id: NX2,
                        operation_id: "op-direct-1",
                        outcome: "again",
                    }));
                    expect(completed.ok).toBe(true);
                    await commitCompetingAttempt({
                        storeB,
                        dirB,
                        sessionId,
                        baseVersion: 1,
                        turnKey: "k2",
                        result: { type: "cancelled" },
                        eventLine: "old-build-cancelled",
                    });
                }
                return { type: "completed", content: `ok-${call}` };
            },
        });

        await h.runTurn({ turnIndex: 1, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k1" } });
        const result = await h.runTurn({ turnIndex: 2, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k2" } });

        expect(result.type).toBe("completed");
        expect(result.snapshotVersion).toBe(2);
        expect(h.recordedEvents).toContainEqual(expect.objectContaining({
            eventType: "session.snapshot_unpublished",
            data: expect.objectContaining({ reason: "foreign_cancelled_winner", modelMemoryCommitted: false }),
        }));
        expect(h.fence.lost).toEqual([
            { nodeExecutionId: NX2, childSessionId: sessionId, reason: "session_lost" },
        ]);
        expect(h.turnEnds.at(-1)?.slice(0, 4)).toEqual([sessionId, 2, 0, "other"]);
    });

    it("inherited prompt decided this turn records exactly one session_lost on foreign_cancelled_winner", async () => {
        const sessionId = `wf-fcw-inherited-${randomUUID()}`;
        let call = 0;
        const h = await makeWorkflowForeignWinnerHarness({
            sessionId,
            visit: { nodeExecutionId: NX1, open: true, inherited: true },
            turn: async (opts, { dirA, dirB, storeB }) => {
                call += 1;
                appendEvent(dirA, sessionId, `turn-${call}`);
                if (call === 2) {
                    const completed = JSON.parse(await opts.controlToolBridge.completeWorkflowNode({
                        node_execution_id: NX1,
                        operation_id: "op-inherited-1",
                        outcome: "again",
                    }));
                    expect(completed.ok).toBe(true);
                    await commitCompetingAttempt({
                        storeB,
                        dirB,
                        sessionId,
                        baseVersion: 1,
                        turnKey: "k2",
                        result: { type: "cancelled" },
                        eventLine: "old-build-cancelled",
                    });
                }
                return { type: "completed", content: `ok-${call}` };
            },
        });

        await h.runTurn({ turnIndex: 1, prompt: "[SYSTEM: a timer fired]", snapshot: { turnKey: "k1" } });
        const result = await h.runTurn({ turnIndex: 2, prompt: "[SYSTEM: a timer fired]", snapshot: { turnKey: "k2" } });

        expect(result.type).toBe("completed");
        expect(result.snapshotVersion).toBe(2);
        expect(h.fence.lost).toEqual([
            { nodeExecutionId: NX1, childSessionId: sessionId, reason: "session_lost" },
        ]);
    });

    it("records no false memory loss when the racing older build decided the visit and its committed snapshot won", async () => {
        const sessionId = `wf-fcw-racer-${randomUUID()}`;
        let call = 0;
        const h = await makeWorkflowForeignWinnerHarness({
            sessionId,
            visit: { nodeExecutionId: NX2, open: true, inherited: false },
            turn: async (_opts, { dirA, dirB, storeB, fence }) => {
                call += 1;
                appendEvent(dirA, sessionId, `turn-${call}`);
                if (call === 2) {
                    // Older build decided the visit in the workflow store and committed that conversation at v2.
                    // The deciding conversation is the one stored, so this attempt must not record a false loss.
                    fence.nodeState = "completed";
                    await commitCompetingAttempt({
                        storeB,
                        dirB,
                        sessionId,
                        baseVersion: 1,
                        turnKey: "k2",
                        result: { type: "cancelled" },
                        eventLine: "old-build-decided-then-cancelled",
                    });
                }
                return { type: "completed", content: `ok-${call}` };
            },
        });

        await h.runTurn({ turnIndex: 1, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k1" } });
        const result = await h.runTurn({ turnIndex: 2, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k2" } });

        expect(result.type).toBe("completed");
        expect(result.snapshotVersion).toBe(2);
        expect(h.recordedEvents).toContainEqual(expect.objectContaining({
            eventType: "session.snapshot_unpublished",
            data: expect.objectContaining({ reason: "foreign_cancelled_winner", modelMemoryCommitted: false }),
        }));
        expect(h.fence.lost).toEqual([]);
    });

    it("same-turnKey adoption of a real completed result records no memory loss", async () => {
        const sessionId = `wf-fcw-adopt-${randomUUID()}`;
        let call = 0;
        const h = await makeWorkflowForeignWinnerHarness({
            sessionId,
            visit: { nodeExecutionId: NX2, open: true, inherited: false },
            turn: async (opts, { dirA, dirB, storeB }) => {
                call += 1;
                appendEvent(dirA, sessionId, `turn-${call}`);
                if (call === 2) {
                    const completed = JSON.parse(await opts.controlToolBridge.completeWorkflowNode({
                        node_execution_id: NX2,
                        operation_id: "op-adopt-1",
                        outcome: "again",
                    }));
                    expect(completed.ok).toBe(true);
                    await commitCompetingAttempt({
                        storeB,
                        dirB,
                        sessionId,
                        baseVersion: 1,
                        turnKey: "k2",
                        result: { type: "completed", content: "winner-reply" },
                        eventLine: "real-winner",
                    });
                }
                return { type: "completed", content: `loser-${call}` };
            },
        });

        await h.runTurn({ turnIndex: 1, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k1" } });
        const result = await h.runTurn({ turnIndex: 2, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k2" } });

        expect(result).toMatchObject({ type: "completed", content: "winner-reply", snapshotVersion: 2 });
        expect(h.fence.lost).toEqual([]);
        expect(h.recordedEvents.filter(e => e.eventType === "session.snapshot_unpublished")).toEqual([]);
    });

    it("undecided Workflow visit hitting foreign_cancelled_winner records no memory loss", async () => {
        const sessionId = `wf-fcw-undecided-${randomUUID()}`;
        let call = 0;
        const h = await makeWorkflowForeignWinnerHarness({
            sessionId,
            visit: { nodeExecutionId: NX2, open: true, inherited: false },
            turn: async (_opts, { dirA, dirB, storeB }) => {
                call += 1;
                appendEvent(dirA, sessionId, `turn-${call}`);
                if (call === 2) {
                    await commitCompetingAttempt({
                        storeB,
                        dirB,
                        sessionId,
                        baseVersion: 1,
                        turnKey: "k2",
                        result: { type: "cancelled" },
                        eventLine: "old-build-cancelled-undecided",
                    });
                }
                return { type: "completed", content: `ok-${call}` };
            },
        });

        await h.runTurn({ turnIndex: 1, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k1" } });
        const result = await h.runTurn({ turnIndex: 2, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k2" } });

        expect(result.type).toBe("completed");
        expect(result.snapshotVersion).toBe(2);
        expect(h.recordedEvents).toContainEqual(expect.objectContaining({
            eventType: "session.snapshot_unpublished",
            data: expect.objectContaining({ reason: "foreign_cancelled_winner", modelMemoryCommitted: false }),
        }));
        expect(h.fence.lost).toEqual([]);
    });
});
