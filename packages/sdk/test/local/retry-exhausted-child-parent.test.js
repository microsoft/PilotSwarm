/**
 * What a parent sees of a child that exhausted its retries (issues 466 and 515 together; audit finding 5
 * on the batch pull request, and finding 7 for the refusal's words).
 *
 * A child whose prompt fails three times parks in state error. It has not ended: its next prompt runs it again.
 * It tells its parent `type=failed verdict=failed state=failed`, so the parent remembers it as failed.
 *
 * Each case drives the real child turn end (handleTurnResult), feeds the notice to a parent (parseChildUpdate,
 * applyChildUpdate), and then the parent's own code: the listing refresh (refreshTrackedSubAgents), a
 * wait_for_agents, a spawn_agent on the orchestration path (handleSubAgentAction), and the in-turn admission
 * (spawnAgentAdmission). No live model or database.
 */
import { describe, expect, it } from 'vitest';
import { applyChildUpdate, handleSubAgentAction, parseChildUpdate, refreshTrackedSubAgents } from '../../src/orchestration/agents.ts';
import { createInitialState, deriveOptions, MAX_SUB_AGENTS } from '../../src/orchestration/state.ts';
import { handleTurnResult } from '../../src/orchestration/turn.ts';
import {
    CHILD_BUDGET_AGENT_STATES, CHILD_BUDGET_RUN_STATUSES, childBudgetWords, spawnAgentAdmission, spawnAgentBudgetRefusal,
    WORKFLOW_CHILD_BUDGET_MAX,
} from '../../src/child-budget.ts';

const CHILD = 'cccc0000-0000-4000-8000-000000000001';
const CHILD_ORCH = `session-${CHILD}`;
/** The text of a thrown activity error as the orchestration receives it (measured on duroxide 2026-12-13). */
const activityError = (activity, message) => `Activity '${activity}' JS execution failed: GenericFailure, Error: ${message}`;
/** queueFollowup stores a `[SYSTEM: ...]` prompt without its wrapper. */
const unwrapped = (systemPrompt) => systemPrompt.slice('[SYSTEM: '.length, -1);
/**
 * The session catalog's count of a parent's children (child-budget.ts childBudgetCountSql), over the rows a test
 * gives: a sub-agent `{ state }` counts while its state has not ended, a Workflow `{ kind: 'workflow', liveRun }`
 * while its live run is active.
 */
const catalogCount = (rows) => rows.filter(row => row.kind === 'workflow'
    ? CHILD_BUDGET_RUN_STATUSES.includes(row.liveRun)
    : CHILD_BUDGET_AGENT_STATES.includes(row.state)).length;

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
                case 'create': {
                    // The creation counts the catalog's rows under the session's lock and refuses a full session.
                    const counted = effects.catalog ? catalogCount(effects.catalog) : 0;
                    const refusal = effects.createError ?? (counted >= WORKFLOW_CHILD_BUDGET_MAX
                        ? activityError('spawnChildSession', childBudgetWords(counted, WORKFLOW_CHILD_BUDGET_MAX)) : null);
                    if (refusal) { next = generator.throw(new Error(refusal)); continue; }
                    created.push(e.args); answer = 'new-child';
                    break;
                }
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
function parentAfterNotice({ siblings = [], createError, catalog } = {}) {
    const parent = fixture({ sessionId: 'parent', parentSessionId: undefined,
        subAgents: [...siblings, { sessionId: CHILD, orchId: CHILD_ORCH, task: 'work', status: 'running' }] },
    { createError, catalog });
    parent.drive(applyChildUpdate(parent.runtime, parseChildUpdate(exhaustionNotice()), { lookupStatus: true }));
    return parent;
}

/** The parent's refresh after a turn, with the child's status as the listing shows it. */
function refresh(parent, siblings, childStatus) {
    parent.effects.children = listed(siblings, childStatus);
    parent.drive(refreshTrackedSubAgents(parent.runtime));
    return parent.runtime.state.subAgents.find(agent => agent.sessionId === CHILD);
}

describe('a child that exhausted its retries is not ended (issues 466, 515)', () => {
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

// ─── The limit on the orchestration path against the catalog's count (issue 515; ruling R5, part a) ───

describe('the 100-child limit on the orchestration path against the catalog\'s count (issue 515)', () => {
    /** The in-turn path's answer for the same catalog rows (session-proxy.ts asks the catalog's count). */
    const inTurn = (catalog) => spawnAgentAdmission({ parentSessionId: 'parent', max: WORKFLOW_CHILD_BUDGET_MAX,
        countBudgetChildren: async () => catalogCount(catalog), directChildren: async () => [] });

    it('99 children at work and one parked in error: the spawn is refused, with the in-turn path\'s words', async () => {
        const siblings = others(MAX_SUB_AGENTS - 1);
        const catalog = [...siblings.map(() => ({ state: 'running' })), { state: 'error' }];
        const parent = parentAfterNotice({ siblings, catalog });
        expect(refresh(parent, siblings, 'error').status, 'the parent remembers the parked child as failed').toBe('failed');
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'spawn_agent', task: 'one more' }));
        const admission = await inTurn(catalog);
        expect(admission.count, 'the catalog counts the parked child').toBe(100);
        expect(parent.created, 'no child is created').toHaveLength(0);
        expect(parent.runtime.state.pendingPrompt).toBe(unwrapped(admission.refusal));
        expect(parent.runtime.state.pendingPrompt).toBe(unwrapped(spawnAgentBudgetRefusal(100, 100)));
        expect(parent.runtime.state.subAgents).toHaveLength(MAX_SUB_AGENTS);
    });

    // The orchestration path refuses from the parent's own list before it asks anything. Its list holds every listed
    // child that is not a system session. The catalog counts a Workflow only while its live run is active, so a
    // Workflow draft with a test run in progress is in the list (its status shows the test run) and not in the count.
    //
    // Open (ruling R5, part a). Two smaller changes were tried and do not hold:
    // - Without the refusal from the own list, the creation's count decides. Six cases of
    //   child-lifecycle-parent-view.test.js (a file of main) and two of unit/spawn-agent-child-budget.test.mjs
    //   require a refusal from the own list, before captureSpawnTools and with no creation.
    // - No activity of today returns the catalog's count. The listing has no live-run status, and those cases
    //   answer the listing with no child while the own list holds 100.
    // What is left is a new activity for the catalog's count, with the own list as its fallback.
    it.fails('OPEN, needs an activity for the catalog\'s count: an own-list entry that the catalog does not count (a Workflow draft under test) must not refuse the spawn', async () => {
        const siblings = others(MAX_SUB_AGENTS - 1);
        const draft = { sessionId: 'wf-draft', orchId: 'session-wf-draft', task: 'a Workflow draft', status: 'running' };
        const catalog = [...siblings.map(() => ({ state: 'running' })), { kind: 'workflow', state: 'running', liveRun: null }];
        const parent = fixture({ sessionId: 'parent', parentSessionId: undefined, subAgents: [...siblings, draft] }, { catalog });
        parent.effects.children = [...siblings, draft].map(agent => ({ orchId: agent.orchId, sessionId: agent.sessionId,
            sessionKind: agent === draft ? 'workflow' : 'agent', status: 'running' }));
        parent.drive(refreshTrackedSubAgents(parent.runtime));
        expect(parent.runtime.state.subAgents.filter(agent => agent.status === 'running'), 'the own list holds 100').toHaveLength(100);
        const admission = await inTurn(catalog);
        expect(admission.count, 'the catalog counts 99').toBe(99);
        expect(admission.refusal, 'the in-turn path lets the spawn pass').toBeNull();
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'spawn_agent', task: 'one more' }));
        expect(parent.created, 'the orchestration path creates the child').toHaveLength(1);
        expect(parent.runtime.state.pendingPrompt).toMatch(/^Sub-agent spawned successfully\./);
    });
});
