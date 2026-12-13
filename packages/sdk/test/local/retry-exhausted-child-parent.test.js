/**
 * What a parent sees of a child that exhausted its retries (issues 466, 515 and 517 together; audit finding 5
 * on the batch pull request, and finding 7 for the refusal's words).
 *
 * A child whose prompt fails three times parks in state error. It has not ended: its next prompt runs it again.
 * It tells its parent `type=failed verdict=failed state=failed`, so the parent remembers it as failed.
 *
 * Each case drives the real child turn end (handleTurnResult), feeds the notice to a parent (parseChildUpdate,
 * applyChildUpdate), and then the parent's own code: the listing refresh (refreshTrackedSubAgents), a
 * wait_for_agents, a spawn_agent on the orchestration path (handleSubAgentAction), the in-turn admission
 * (spawnAgentAdmission), and the real latest orchestration for the interrupted wait. No live model or database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyChildUpdate, handleSubAgentAction, parseChildUpdate, refreshTrackedSubAgents } from '../../src/orchestration/agents.ts';
import { createInitialState, deriveOptions, MAX_SUB_AGENTS } from '../../src/orchestration/state.ts';
import { handleTurnResult } from '../../src/orchestration/turn.ts';
import { childBudgetWords, spawnAgentAdmission, spawnAgentBudgetRefusal, WORKFLOW_CHILD_BUDGET_MAX } from '../../src/child-budget.ts';

let mockSession;
let mockManager;

vi.mock('../../src/session-proxy.js', () => ({
    createSessionProxy: () => mockSession,
    createSessionManagerProxy: () => mockManager,
}));

const CHILD = 'cccc0000-0000-4000-8000-000000000001';
const CHILD_ORCH = `session-${CHILD}`;
/** The text of a thrown activity error as the orchestration receives it (measured on duroxide 2026-12-13). */
const activityError = (activity, message) => `Activity '${activity}' JS execution failed: GenericFailure, Error: ${message}`;
/** queueFollowup stores a `[SYSTEM: ...]` prompt without its wrapper. */
const unwrapped = (systemPrompt) => systemPrompt.slice('[SYSTEM: '.length, -1);

// ─── Function-level fixture: one session's runtime, with its effects answered by the test ───

function fixture(overrides = {}, effects = {}) {
    const input = { sessionId: CHILD, parentSessionId: 'parent', config: {}, iteration: 0, ...overrides };
    const options = deriveOptions(input);
    const sent = [], created = [], values = new Map();
    const effect = (kind, args) => ({ kind, ...args });
    const runtime = {
        input, options, state: createInitialState(input, options),
        ctx: { traceInfo() {}, setCustomStatus() {},
            getValue: key => values.get(key) ?? null, setValue: (key, value) => values.set(key, value),
            clearValue: key => values.delete(key), utcNow: () => effect('now'),
        },
        manager: {
            listChildSessions: () => effect('children'),
            getSessionStatus: () => effect('status'),
            sendToSession: (id, prompt) => effect('send', { id, prompt }),
            recordSessionEvent: () => effect('ignored'),
            updateCmsState: () => effect('ignored'),
            spawnChildSession: (...args) => effect('create', { args }),
        },
        session: { captureSpawnTools: () => effect('tools') },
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
                case 'tools': answer = {}; break;
                case 'create':
                    if (effects.createError) { next = generator.throw(new Error(effects.createError)); continue; }
                    created.push(e.args); answer = 'new-child';
                    break;
                default: break;
            }
            next = generator.next(answer);
        }
        expect(next.done, 'generator must settle').toBe(true);
        return next.value;
    };
    return { runtime, drive, sent, created, effects };
}

/** The notice that the real child sends when its third attempt fails. */
function exhaustionNotice() {
    const child = fixture({ retryCount: 2 });
    child.runtime.state.retryCount = 2;
    child.drive(handleTurnResult(child.runtime, { type: 'error', message: 'provider melted (HTTP 503)' }, 'work', undefined, ['cm-1']));
    expect(child.runtime.state.blockedError?.message, 'the child parks in error').toBe('Failed after 3 attempts: provider melted (HTTP 503)');
    expect(child.sent).toHaveLength(1);
    return child.sent[0].prompt;
}

const others = (count) => Array.from({ length: count }, (_, i) => ({ sessionId: `k${i}`, orchId: `session-k${i}`, task: 't', status: 'running' }));
const listed = (agents, childStatus) => [
    ...agents.map(agent => ({ orchId: agent.orchId, sessionId: agent.sessionId, sessionKind: 'agent', status: 'running' })),
    { orchId: CHILD_ORCH, sessionId: CHILD, sessionKind: 'agent', status: childStatus },
];

/** A parent that tracks `siblings` and the child, after it received the child's exhaustion notice. */
function parentAfterNotice({ siblings = [], createError } = {}) {
    const parent = fixture({ sessionId: 'parent', parentSessionId: undefined,
        subAgents: [...siblings, { sessionId: CHILD, orchId: CHILD_ORCH, task: 'work', status: 'running' }] },
    { createError });
    parent.drive(applyChildUpdate(parent.runtime, parseChildUpdate(exhaustionNotice()), { lookupStatus: true }));
    return parent;
}

/** The parent's refresh after a turn, with the child's status as the listing shows it. */
function refresh(parent, siblings, childStatus) {
    parent.effects.children = listed(siblings, childStatus);
    parent.drive(refreshTrackedSubAgents(parent.runtime));
    return parent.runtime.state.subAgents.find(agent => agent.sessionId === CHILD);
}

describe('a child that exhausted its retries is not ended (issues 466, 515, 517)', () => {
    beforeEach(() => { mockSession = null; mockManager = null; });

    it('while it is parked in error, its failure settles a parent wait on it', () => {
        const parent = parentAfterNotice();
        expect(refresh(parent, [], 'error').status, 'a listing that still shows error changes nothing').toBe('failed');
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'wait_for_agents', agentIds: [CHILD_ORCH] }));
        expect(parent.runtime.state.waitingForAgentIds ?? null).toBeNull();
        expect(parent.runtime.state.pendingPrompt).toContain('Failed after 3 attempts: provider melted (HTTP 503)');
    });

    it('after it gets a prompt and works again, the parent tracks it again and wait_for_agents waits for it', () => {
        const parent = parentAfterNotice();
        expect(refresh(parent, [], 'running').status).toBe('running');
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'wait_for_agents', agentIds: [CHILD_ORCH] }));
        expect(parent.runtime.state.waitingForAgentIds).toEqual([CHILD_ORCH]);
    });

    it.each(['idle', 'waiting', 'input_required'])('a listing that shows it %s after its retry replaces the remembered failure', (status) => {
        expect(refresh(parentAfterNotice(), [], status).status).toBe(status);
    });

    it('a child that failed for good stays failed, and a completed or cancelled child keeps its status', () => {
        expect(refresh(parentAfterNotice(), [], 'failed').status).toBe('failed');
        for (const ended of ['completed', 'cancelled']) {
            const parent = fixture({ sessionId: 'parent', parentSessionId: undefined,
                subAgents: [{ sessionId: CHILD, orchId: CHILD_ORCH, task: 'work', status: ended }] });
            expect(refresh(parent, [], 'running').status).toBe(ended);
        }
    });

    it('limit, orchestration path: after it works again it counts, and the spawn is refused before a creation', () => {
        const siblings = others(MAX_SUB_AGENTS - 1);
        const parent = parentAfterNotice({ siblings });
        refresh(parent, siblings, 'running');
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'spawn_agent', task: 'one more' }));
        expect(parent.created, 'no creation is tried').toHaveLength(0);
        expect(parent.runtime.state.pendingPrompt).toBe(unwrapped(spawnAgentBudgetRefusal(100, 100)));
    });

    it('limit, orchestration path: while it is parked in error the creation counts it, and the refusal has the limit\'s words', () => {
        // The session catalog counts a child in state error (child-budget.ts). The parent remembers it as failed, so
        // its own count is 99 and the creation is tried. The creation refuses with code CHILD_LIMIT; the
        // orchestration receives the activity's error text.
        const siblings = others(MAX_SUB_AGENTS - 1);
        const parent = parentAfterNotice({ siblings, createError: activityError('spawnChildSession', childBudgetWords(100, 100)) });
        refresh(parent, siblings, 'error');
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'spawn_agent', task: 'one more' }));
        expect(parent.runtime.state.pendingPrompt).toBe(unwrapped(spawnAgentBudgetRefusal(100, 100)));
        expect(parent.runtime.state.subAgents).toHaveLength(MAX_SUB_AGENTS);
    });

    it('limit, orchestration path: another failed creation keeps its own text', () => {
        const parent = parentAfterNotice({ createError: activityError('spawnChildSession', 'WORKSPACE_BUSY: the folder is in use') });
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'spawn_agent', task: 'one more' }));
        expect(parent.runtime.state.pendingPrompt).toBe(
            `spawn_agent failed: ${activityError('spawnChildSession', 'WORKSPACE_BUSY: the folder is in use')}`);
    });

    it.each(['error', 'running'])('limit, in-turn path: a child in state %s counts, with the same refusal as the orchestration path', async (status) => {
        const admission = await spawnAgentAdmission({
            parentSessionId: 'parent',
            max: WORKFLOW_CHILD_BUDGET_MAX,
            directChildren: async () => [...others(WORKFLOW_CHILD_BUDGET_MAX - 1), { status }],
        });
        expect(admission.count).toBe(100);
        expect(admission.refusal).toBe(spawnAgentBudgetRefusal(100, 100));
    });
});

// ─── The real latest orchestration, with virtual time: the parent's interrupted wait (issue 517) ───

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
                for (const e of effect.args[1] ?? []) recorded.push(e);
                return undefined;
            case 'manager.listChildSessions': return JSON.stringify(childListing(turns.length));
            case 'manager.getSessionStatus': return JSON.stringify({ status: childListing(turns.length)[0]?.status ?? 'idle' });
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

async function runParent(harness) {
    const { DURABLE_SESSION_LATEST_VERSION } = await import('../../src/orchestration-version.ts');
    const mod = await import('../../src/orchestration.ts');
    const handler = mod[`durableSessionOrchestration_${DURABLE_SESSION_LATEST_VERSION.replace(/\./g, '_')}`];
    let gen = handler(harness.ctx, {
        sessionId: 'parent-session',
        config: { model: 'azure-openai:gpt-5.4-mini' },
        iteration: 0, isSystem: false, blobEnabled: false, idleTimeout: -1,
        subAgents: [{ orchId: CHILD_ORCH, sessionId: CHILD, task: 'work', status: 'running', expectsReport: true }],
    });
    let input, thrown = null;
    for (let step = 0; step < 600; step += 1) {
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

describe('a parent wait that a retry-exhausted child interrupted (issue 517, orchestration 1.0.88)', () => {
    beforeEach(() => { mockSession = null; mockManager = null; });

    /** The parent waits 180 s on the child. After 5 s the child's exhaustion notice interrupts the wait. */
    const scenario = (childStatusAfterNotice) => createOrchestrationHarness({
        turnResults: [
            { type: 'wait', seconds: 180, reason: 'Waiting on the child', content: 'Waiting on the child.' },
            { type: 'completed', content: 'The child failed. I sent it the task again.' },
            { type: 'completed', content: 'The wait is over.' },
        ],
        messages: [
            { atMs: 0, payload: { prompt: 'Start the child and wait for it.' } },
            { atMs: 5_000, payload: { prompt: exhaustionNotice() } },
        ],
        childListing: (turnCount) => [
            { orchId: CHILD_ORCH, sessionId: CHILD, sessionKind: 'agent', status: turnCount < 2 ? 'running' : childStatusAfterNotice },
        ],
    });
    const waitsCompleted = (h) => h.recorded.filter((e) => e.eventType === 'session.wait_completed');

    it('keeps the wait when the child got a prompt and works again', async () => {
        const h = scenario('running');
        expect(await runParent(h)).toBe('idle');
        expect(h.turns[1].prompt).toContain('Failed after 3 attempts: provider melted (HTTP 503)');
        expect(h.turns, 'the wait resumes and fires').toHaveLength(3);
        expect(waitsCompleted(h)).toHaveLength(1);
        expect(h.turns[2].prompt).toMatch(/The \d+ second wait is now complete\./);
    });

    it('drops the wait while the child stays parked in error, as for an idle child', async () => {
        const h = scenario('error');
        expect(await runParent(h)).toBe('idle');
        expect(h.turns).toHaveLength(2);
        expect(waitsCompleted(h)).toHaveLength(0);
    });
});
