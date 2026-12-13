/**
 * A child in a retry backoff, as its parent sees it (issues 466 and 517; ruling R5, part b, on the batch-3 pull request).
 *
 * A child whose turn failed retries by itself after a delay (15 s, then 30 s). It needs no prompt and tells its parent
 * nothing. Until the retry runs, its status reads `error`. A child that used up its retries reads `error` too: that
 * child is parked, told its parent `state=failed` (issue 466), and does nothing until a prompt arrives. The parent
 * remembers a parked child as failed. When that child gets a prompt and its new attempt fails, it is in a backoff:
 * at work again, with the status of a parked child. A listing of the children gives the parent the status only.
 *
 * Each case drives the real child turn end (handleTurnResult) and the parent's own code: the listing refresh
 * (refreshTrackedSubAgents), wait_for_agents and its poll (handleSubAgentAction, processTimer), and the real latest
 * orchestration for an interrupted wait. No live model or database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyChildUpdate, handleSubAgentAction, parseChildUpdate, refreshTrackedSubAgents } from '../../src/orchestration/agents.ts';
import { createInitialState, deriveOptions } from '../../src/orchestration/state.ts';
import { handleTurnResult, processTimer } from '../../src/orchestration/turn.ts';
import { DURABLE_SESSION_LATEST_VERSION } from '../../src/orchestration-version.ts';
import { deriveStatusFromCmsAndRuntime } from '../../src/session-status.ts';

let mockSession;
let mockManager;

vi.mock('../../src/session-proxy.js', () => ({
    createSessionProxy: () => mockSession,
    createSessionManagerProxy: () => mockManager,
}));

const CHILD = 'cccc0000-0000-4000-8000-000000000001';
const CHILD_ORCH = `session-${CHILD}`;
const SIBLING = 'cccc0000-0000-4000-8000-000000000002';
const FAILURE = 'provider melted (HTTP 503)';

// ─── Function-level fixture: one session's runtime, with its effects answered by the test ───

function fixture(overrides = {}, effects = {}) {
    const input = { sessionId: CHILD, parentSessionId: 'parent', config: {}, iteration: 0, ...overrides };
    const options = deriveOptions(input);
    const sent = [], statuses = [], timers = [], values = new Map();
    const effect = (kind, args) => ({ kind, ...args });
    const runtime = {
        input, options, state: createInitialState(input, options),
        versions: { currentVersion: DURABLE_SESSION_LATEST_VERSION, latestVersion: DURABLE_SESSION_LATEST_VERSION },
        ctx: { traceInfo() {}, setCustomStatus: status => statuses.push(JSON.parse(status)),
            getValue: key => values.get(key) ?? null, setValue: (key, value) => values.set(key, value),
            clearValue: key => values.delete(key), utcNow: () => effect('now'),
            scheduleTimer: ms => effect('timer', { ms }),
            continueAsNewVersioned: () => effect('continue'),
        },
        manager: {
            listChildSessions: () => effect('children'),
            getSessionStatus: () => effect('status'),
            sendToSession: (id, prompt) => effect('send', { id, prompt }),
            recordSessionEvent: () => effect('ignored'),
            updateCmsState: () => effect('ignored'),
        },
    };
    const drive = generator => {
        let next = generator.next();
        for (let n = 0; !next.done && n < 100; n++) {
            const e = next.value ?? {};
            let answer;
            switch (e.kind) {
                case 'now': answer = 1000; break;
                case 'children': answer = JSON.stringify(effects.children ?? []); break;
                case 'status': answer = JSON.stringify(effects.status ?? {}); break;
                case 'send': sent.push(e); break;
                case 'timer': timers.push(e.ms); break;
                default: break;
            }
            next = generator.next(answer);
        }
        expect(next.done, 'generator must settle').toBe(true);
        return next.value;
    };
    return { runtime, drive, sent, statuses, timers, effects };
}

/** The real child's turn end after `failedBefore` failed attempts of its prompt: its last status and what it sent. */
function childAfterFailedAttempt(failedBefore) {
    const child = fixture({ retryCount: failedBefore });
    child.runtime.state.retryCount = failedBefore;
    child.drive(handleTurnResult(child.runtime, { type: 'error', message: FAILURE }, 'work', undefined, ['cm-1']));
    return { status: child.statuses.at(-1), sent: child.sent.map(entry => entry.prompt), timers: child.timers };
}

/**
 * The status that a listing of the children shows for a child with this status signal. Its failed turn wrote state
 * error on its session row (the turn activity's writeback), and its orchestration is running.
 */
const listedStatus = (signal) => deriveStatusFromCmsAndRuntime({
    row: { sessionKind: 'agent', parentSessionId: 'parent', isSystem: false, state: 'error' },
    customStatus: signal, orchestrationStatus: 'Running',
});

/** The notice of a child that used up its retries (its third attempt failed). */
const exhaustionNotice = () => childAfterFailedAttempt(2).sent[0];

/** The notice that a child sends when a turn of it ends with an answer. */
function turnEndNotice(sessionId, content) {
    const child = fixture({ sessionId });
    child.drive(handleTurnResult(child.runtime, { type: 'completed', content }, 'work'));
    expect(child.sent, 'the turn end sends one notice').toHaveLength(1);
    return child.sent[0].prompt;
}

/** A parent that tracks the child as running. With `exhausted`, it then received the child's exhaustion notice. */
function parentOfChild({ exhausted }) {
    const parent = fixture({ sessionId: 'parent', parentSessionId: undefined,
        subAgents: [{ sessionId: CHILD, orchId: CHILD_ORCH, task: 'work', status: 'running' }] });
    if (exhausted) parent.drive(applyChildUpdate(parent.runtime, parseChildUpdate(exhaustionNotice()), { lookupStatus: true }));
    return parent;
}

/** The parent's refresh after a turn, with the child's status as the listing shows it. */
function refresh(parent, childStatus) {
    parent.effects.children = [{ orchId: CHILD_ORCH, sessionId: CHILD, sessionKind: 'agent', status: childStatus }];
    parent.drive(refreshTrackedSubAgents(parent.runtime));
    return parent.runtime.state.subAgents.find(agent => agent.sessionId === CHILD);
}

describe('a child in a retry backoff, as its parent sees it (issues 466, 517)', () => {
    beforeEach(() => { mockSession = null; mockManager = null; });

    it('the child reads error, as a parked child does, but it retries by itself and sends its parent no notice', () => {
        const backoff = childAfterFailedAttempt(0);
        expect(backoff.status).toMatchObject({ status: 'error', error: `${FAILURE} (retry 1/3 in 15s)` });
        expect(backoff.timers, 'its own timer runs the retry').toEqual([15_000]);
        expect(backoff.sent, 'no notice to the parent').toHaveLength(0);

        const parked = childAfterFailedAttempt(2);
        expect(parked.status).toMatchObject({ status: 'error', error: `Failed after 3 attempts: ${FAILURE}`, retriesExhausted: true });
        expect(parked.timers, 'no timer: it waits for a prompt').toEqual([]);
        expect(parked.sent).toHaveLength(1);
        expect(parked.sent[0]).toMatch(/^\[CHILD_UPDATE [^\]]*type=failed [^\]]*state=failed\]/);

        // A listing shows the same status for both.
        expect(listedStatus(backoff.status)).toBe('error');
        expect(listedStatus(parked.status)).toBe('error');
    });

    it('a child that the parent tracks as running: a backoff does not settle wait_for_agents, and the poll keeps waiting', () => {
        const parent = parentOfChild({ exhausted: false });
        expect(refresh(parent, 'error').status, 'a listing that shows error keeps it running').toBe('running');
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'wait_for_agents', agentIds: [CHILD_ORCH] }));
        expect(parent.runtime.state.waitingForAgentIds).toEqual([CHILD_ORCH]);

        parent.effects.status = { status: 'error', error: `${FAILURE} (retry 1/3 in 15s)` };
        parent.drive(processTimer(parent.runtime, { timer: parent.runtime.state.activeTimer }));
        expect(parent.runtime.state.waitingForAgentIds, 'the 30 second poll reads error and waits on').toEqual([CHILD_ORCH]);
        expect(parent.runtime.state.activeTimer?.type).toBe('agent-poll');
    });

    // The child used up its retries and told its parent. Then it got a prompt, and its new attempt failed: it is in
    // a backoff and will retry by itself. The listing shows error, as before the prompt, so the parent keeps the
    // remembered failure. The wait is answered at once, although the child is at work.
    //
    // Open follow-up (ruling R5, part b), not from this batch. The parent needs a way to tell a backoff from a parked
    // child, and the status alone does not give it. Orchestration 1.0.87 keeps a remembered failure over every
    // listing too: its child sends the same notice for a failure that no retry can fix, and parks in the same way.
    it('today, open follow-up: a child that the parent remembers as failed, in a backoff after a new prompt, settles wait_for_agents with its old failure', () => {
        const parent = parentOfChild({ exhausted: true });
        expect(refresh(parent, 'error').status).toBe('failed');
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'wait_for_agents', agentIds: [CHILD_ORCH] }));
        expect(parent.runtime.state.waitingForAgentIds ?? null, 'the wait is answered at once').toBeNull();
        expect(parent.runtime.state.pendingPrompt).toContain(`Failed after 3 attempts: ${FAILURE}`);
    });
});

// ─── The real latest orchestration, with virtual time: the parent's interrupted wait ───

function createOrchestrationHarness({ turnResults, messages, childListing }) {
    const startMs = 1_750_000_000_000;
    const endMs = startMs + 300_000;
    let now = startMs;
    const turns = [], recorded = [];
    const script = [...turnResults];
    const pending = messages
        .map((m, idx) => ({ idx, atMs: startMs + m.atMs, payload: JSON.stringify(m.payload) }))
        .sort((a, b) => a.atMs - b.atMs || a.idx - b.idx);
    const hasDue = () => pending.some((m) => m.atMs <= now);
    const nextDue = () => {
        const i = pending.findIndex((m) => m.atMs <= now);
        return i < 0 ? null : pending.splice(i, 1)[0].payload;
    };

    mockSession = new Proxy({}, {
        get: (_t, prop) => prop === 'runTurn'
            ? (prompt) => { turns.push({ prompt, atMs: now - startMs }); return { effect: 'runTurn' }; }
            : (...args) => ({ effect: `session.${String(prop)}`, args }),
    });
    mockManager = new Proxy({}, {
        get: (_t, prop) => (...args) => ({ effect: `manager.${String(prop)}`, args }),
    });

    const values = new Map();
    const ctx = {
        traceInfo: () => {}, traceWarn: () => {}, setCustomStatus: () => {},
        getValue: (k) => (values.has(k) ? values.get(k) : null),
        setValue: (k, v) => values.set(k, v),
        clearValue: (k) => values.delete(k),
        utcNow: () => ({ effect: 'utcNow' }),
        newGuid: () => ({ effect: 'newGuid' }),
        scheduleTimer: (ms) => ({ effect: 'scheduleTimer', ms }),
        dequeueEvent: (name) => ({ effect: 'dequeueEvent', name }),
        race: (left, right) => ({ effect: 'race', left, right }),
        continueAsNewVersioned: (input, version) => ({ effect: 'continueAsNew', input, version }),
        hasQueuedEvents: () => hasDue(),
    };

    let guidSeq = 1;
    const resolve = (effect) => {
        if (!effect || typeof effect !== 'object') return undefined;
        switch (effect.effect) {
            case 'utcNow': return now;
            case 'newGuid': return `00000000-0000-4000-8000-${String(guidSeq++).padStart(12, '0')}`;
            case 'dequeueEvent': {
                const due = nextDue();
                if (due != null) return due;
                if (pending.length > 0 && pending[0].atMs <= endMs) { now = pending[0].atMs; return pending.shift().payload; }
                return { effect: 'IDLE_BLOCKED' };
            }
            case 'runTurn': {
                if (script.length === 0) throw new Error(`runTurn past script (turn #${turns.length})`);
                return script.shift();
            }
            case 'race': {
                const sides = [effect.left, effect.right];
                const dequeueIx = sides.findIndex((s) => s?.effect === 'dequeueEvent');
                const timerIx = sides.findIndex((s) => s?.effect === 'scheduleTimer');
                if (dequeueIx >= 0 && hasDue()) return { index: dequeueIx, value: nextDue() };
                const fireAt = now + (timerIx >= 0 ? sides[timerIx].ms : 0);
                if (dequeueIx >= 0 && pending.length > 0 && pending[0].atMs < fireAt && pending[0].atMs <= endMs) {
                    now = pending[0].atMs;
                    return { index: dequeueIx, value: pending.shift().payload };
                }
                if (fireAt <= endMs) { now = fireAt; return { index: timerIx }; }
                return { effect: 'HORIZON_REACHED' };
            }
            case 'manager.recordSessionEvent':
                for (const e of effect.args[1] ?? []) recorded.push({ ...e, atMs: now - startMs });
                return undefined;
            case 'manager.listChildSessions': return JSON.stringify(childListing(turns.length));
            case 'manager.getSessionStatus': {
                const row = childListing(turns.length).find((child) => child.sessionId === effect.args[0]);
                return JSON.stringify({ status: row?.status ?? 'idle' });
            }
            case 'manager.getWorkerSessionPolicy': return { policy: null, allowedAgentNames: [] };
            case 'manager.listModels': return [];
            case 'manager.resolveAgentConfig':
            case 'manager.loadKnowledgeIndex':
            case 'manager.getOrchestrationStats':
                return null;
            default: return undefined;
        }
    };
    return { ctx, turns, recorded, resolve };
}

async function runParent(harness, subAgents) {
    const mod = await import('../../src/orchestration.ts');
    const handler = mod[`durableSessionOrchestration_${DURABLE_SESSION_LATEST_VERSION.replace(/\./g, '_')}`];
    let gen = handler(harness.ctx, {
        sessionId: 'parent-session',
        config: { model: 'azure-openai:gpt-5.4-mini' },
        iteration: 0, isSystem: false, blobEnabled: false, idleTimeout: -1,
        subAgents,
    });
    let input, thrown = null;
    for (let step = 0; step < 800; step += 1) {
        const next = thrown ? gen.throw(thrown) : gen.next(input);
        thrown = null;
        if (next.done) return 'return';
        const effect = next.value;
        if (effect?.effect === 'continueAsNew') { gen = handler(harness.ctx, effect.input); input = undefined; continue; }
        try { input = harness.resolve(effect); } catch (err) { thrown = err; input = undefined; continue; }
        if (input?.effect === 'IDLE_BLOCKED') return 'idle';
        if (input?.effect === 'HORIZON_REACHED') return 'horizon';
    }
    throw new Error('runParent exceeded its step limit');
}

const tracked = (sessionId) => ({ orchId: `session-${sessionId}`, sessionId, task: 'work', status: 'running', expectsReport: true });
const listed = (sessionId, status) => ({ orchId: `session-${sessionId}`, sessionId, sessionKind: 'agent', status });
/** What happened to the parent: when each turn started (whole seconds), and the waits that ran to their end. */
const outcome = (h) => ({
    turnsAtSec: h.turns.map((turn) => Math.round(turn.atMs / 1000)),
    waitsCompleted: h.recorded.filter((e) => e.eventType === 'session.wait_completed').length,
});

describe('a parent wait that a child notice interrupted while a child is in a retry backoff (issue 517)', () => {
    beforeEach(() => { mockSession = null; mockManager = null; });

    it('a child that the parent tracks as running: its backoff keeps the rest of the wait, and the wait fires', async () => {
        // The parent waits 180 s on two children. After 5 s the sibling's answer arrives, and it interrupts the wait
        // after its 30 s batch window. At the end of the parent's turn the sibling is idle, and the child is in a
        // backoff after its first failed attempt.
        const h = createOrchestrationHarness({
            turnResults: [
                { type: 'wait', seconds: 180, reason: 'Waiting on the children', content: 'Waiting on the children.' },
                { type: 'completed', content: 'The sibling is done. The child is still at work.' },
                { type: 'completed', content: 'The wait is over.' },
            ],
            messages: [
                { atMs: 0, payload: { prompt: 'Start the children and wait for them.' } },
                { atMs: 5_000, payload: { prompt: turnEndNotice(SIBLING, 'The sibling is done.') } },
            ],
            childListing: (turnCount) => [listed(CHILD, turnCount < 2 ? 'running' : 'error'), listed(SIBLING, turnCount < 2 ? 'running' : 'idle')],
        });
        expect(await runParent(h, [tracked(CHILD), tracked(SIBLING)])).toBe('idle');
        expect(outcome(h)).toEqual({ turnsAtSec: [0, 35, 180], waitsCompleted: 1 });
        expect(h.turns[2].prompt).toMatch(/The \d+ second wait is now complete\./);
    });

    // The parent waits 180 s on the child. The child's exhaustion notice arrives after 5 s and interrupts the wait
    // after its 30 s batch window. The parent's turn sends the child its task again. The child's new attempt fails at
    // once: at the end of the parent's turn the child is in a backoff, and the listing shows error. Its retry works,
    // and it is still at work when the parent's wait ends. The parent remembers the child as failed, but a child
    // that the listing shows in error is not known to have stopped: the rest of the wait is kept, as 1.0.87 keeps it.
    it('a child that the parent remembers as failed, in a backoff after a new prompt: the rest of the wait is kept, and the wait fires', async () => {
        const h = createOrchestrationHarness({
            turnResults: [
                { type: 'wait', seconds: 180, reason: 'Waiting on the child', content: 'Waiting on the child.' },
                { type: 'completed', content: 'The child failed. I sent it the task again.' },
                { type: 'completed', content: 'The wait is over.' },
            ],
            messages: [
                { atMs: 0, payload: { prompt: 'Start the child and wait for it.' } },
                { atMs: 5_000, payload: { prompt: exhaustionNotice() } },
            ],
            childListing: (turnCount) => [listed(CHILD, turnCount === 2 ? 'error' : 'running')],
        });
        expect(await runParent(h, [tracked(CHILD)])).toBe('idle');
        expect(h.turns[1].prompt).toContain(`Failed after 3 attempts: ${FAILURE}`);
        expect(outcome(h)).toEqual({ turnsAtSec: [0, 35, 180], waitsCompleted: 1 });
        expect(h.turns[2].prompt).toMatch(/The \d+ second wait is now complete\./);
    });
});
