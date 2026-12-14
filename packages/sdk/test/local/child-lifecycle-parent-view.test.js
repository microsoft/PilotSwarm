/**
 * What a parent sees of a child's lifecycle (issue 476, orchestration 1.0.87).
 *
 * Each case drives the real child turn end (handleTurnResult) and feeds the notice it
 * sends to a parent (parseChildUpdate, applyChildUpdate, bufferChildUpdate,
 * handleSubAgentAction, and the parent's queue dispatch, decide). Every case fails on
 * orchestration 1.0.86 and passes on 1.0.87, except the spawn-cap boundary pin, which
 * holds on both. No live model or database.
 */
import { describe, it, expect } from 'vitest';
import { applyChildUpdate, handleSubAgentAction, parseChildUpdate } from '../../src/orchestration/agents.ts';
import { bufferChildUpdate, buildPendingChildDigestSystemPrompt } from '../../src/orchestration/lifecycle.ts';
import { decide } from '../../src/orchestration/queue.ts';
import { createInitialState, deriveOptions, MAX_SUB_AGENTS } from '../../src/orchestration/state.ts';
import { handleTurnResult } from '../../src/orchestration/turn.ts';

const NOW = 1000;
const CRON = { cronSchedule: { intervalSeconds: 60, reason: 'poll' } };
const CRON_AT = { cronAtSchedule: { nextFireAtMs: 12000, nextOccurrenceKey: 'tick', firesCompleted: 0 } };

function fixture(overrides = {}, effects = {}) {
    const input = { sessionId: 'child', parentSessionId: 'parent', config: {}, iteration: 5, ...overrides };
    const options = deriveOptions(input);
    const sent = [], values = new Map();
    const effect = (kind, args) => ({ kind, ...args });
    const runtime = {
        input, options, state: createInitialState(input, options),
        versions: { currentVersion: '1.0.78', latestVersion: '1.0.78' },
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
            sendCommandToSession: () => effect('ignored'),
        },
        session: { captureSpawnTools: () => effect('spawn') },
    };
    const drive = generator => {
        let next = generator.next();
        for (let n = 0; !next.done && n < 100; n++) {
            const e = next.value;
            let answer;
            switch (e.kind) {
                case 'now': answer = NOW; break;
                case 'children': answer = JSON.stringify(effects.children ?? []); break;
                case 'status': answer = JSON.stringify(effects.status ?? {}); break;
                case 'send': sent.push(e); break;
                case 'ignored': break;
                case 'spawn': throw new Error('spawn_agent passed the sub-agent cap check');
                default: throw new Error(`Unimplemented fixture effect: ${JSON.stringify(e)}`);
            }
            next = generator.next(answer);
        }
        expect(next.done, 'generator must settle').toBe(true);
        return next.value;
    };
    return { runtime, drive, sent };
}

/** The notice a child sends its parent at the end of one turn. */
function turnEndNotice({ schedule = {}, result, cycleOrigin, contract, reported = false }) {
    const child = fixture({ ...schedule, ...(contract ? { config: { childContract: contract } } : {}) });
    child.runtime.state.reportedFirstCompletionToParent = reported;
    child.drive(handleTurnResult(child.runtime, result, 'work', cycleOrigin));
    return child.sent.map(entry => entry.prompt);
}

/** A parent tracking one child 'kid', after it received a notice. */
function parentAfter(prompt, { status = 'running', others = [], childStatus = {}, contract } = {}) {
    const parent = fixture({ sessionId: 'parent', parentSessionId: undefined,
        subAgents: [...others, { sessionId: 'child', orchId: 'session-child', task: 'watch', status, ...(contract ? { contract } : {}) }] },
        { status: childStatus });
    if (prompt) parent.drive(applyChildUpdate(parent.runtime, parseChildUpdate(prompt), { lookupStatus: true }));
    return parent;
}

/**
 * The parent's next dispatch (queue.ts decide) after the drain buffered the notice from a
 * `material_change` child and its batch window passed. Stops once a parent turn starts.
 */
function parentDispatch(prompt, childStatus) {
    const parent = parentAfter(prompt, { contract: { wakeOn: 'material_change' }, childStatus });
    bufferChildUpdate(parent.runtime, parseChildUpdate(prompt), NOW);
    parent.runtime.state.pendingChildDigest.ready = true;
    const events = [];
    parent.runtime.manager.recordSessionEvent = (_id, list) => { events.push(...list); return { kind: 'ignored' }; };
    const turnStarted = () => (parent.runtime.turnsStarted ?? 0) > 0;
    const generator = decide(parent.runtime);
    let next = { done: false };
    for (let n = 0; !next.done && !turnStarted() && n < 100; n++) {
        try {
            next = generator.next(next.value?.kind === 'now' ? NOW : undefined);
        } catch (error) {
            // Past the turn start the fixture has no model; the turn is what counts here.
            if (!turnStarted()) throw error;
        }
    }
    if (!next.done) generator.return();
    expect(next.done || turnStarted(), 'decide must settle or start a turn').toBe(true);
    return {
        turnStarted: turnStarted(),
        suppressed: events.filter(event => event.eventType === 'session.child_update_suppressed'),
        digestLeft: parent.runtime.state.pendingChildDigest?.updates.length ?? 0,
    };
}

describe('a parent sees a child lifecycle as the child left it', () => {
    it('check_agents reports an idle child as idle, not completed', () => {
        const parent = parentAfter(null, { childStatus: { status: 'idle', result: 'answer' } });
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'check_agents' }));
        expect(parent.runtime.state.subAgents.at(-1).status).toBe('idle');
    });

    it.each([['cron', CRON], ['cron_at', CRON_AT]])('wait_for_agents keeps waiting on a child whose %s timer is armed', (_name, schedule) => {
        const [notice] = turnEndNotice({ schedule, result: { type: 'completed', content: 'first answer' } });
        const parent = parentAfter(notice, { childStatus: { status: 'waiting' } });
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'wait_for_agents', agentIds: ['session-child'] }));
        expect(parent.runtime.state.subAgents.at(-1).status).toBe('running');
        expect(parent.runtime.state.waitingForAgentIds).toEqual(['session-child']);
    });

    it('wait_for_agents keeps waiting on a child that paused with a material wait', () => {
        const [notice] = turnEndNotice({ result: { type: 'wait', seconds: 30, reason: 'work', material: true, content: 'checking again' } });
        expect(parseChildUpdate(notice).content).toBe('checking again');
        const parent = parentAfter(notice, { childStatus: { status: 'waiting' } });
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'wait_for_agents', agentIds: ['session-child'] }));
        expect(parent.runtime.state.waitingForAgentIds).toEqual(['session-child']);
        expect(notice).toMatch(/^\[CHILD_UPDATE [^\]]*state=running next=1970-01-01T00:00:31\.000Z\]/);
    });

    it('a quiet watcher holds wait_for_agents open until it stops its schedule', () => {
        const contract = { wakeOn: 'material_change' };
        const quiet = turnEndNotice({ schedule: CRON, contract, reported: true, cycleOrigin: 'cron',
            result: { type: 'completed', content: 'nothing new', cycleReport: { status: 'quiet', summary: 'quiet' } } });
        expect(quiet, 'a quiet cycle with another wake armed is a heartbeat').toHaveLength(0);
        const [last] = turnEndNotice({ contract, reported: true, cycleOrigin: 'cron',
            result: { type: 'completed', content: 'stopped', cycleReport: { status: 'quiet', summary: 'done' } } });
        expect(last, 'the last cycle wakes the parent').toBeDefined();
        const parent = parentAfter(last, { childStatus: { status: 'idle' } });
        expect(parent.runtime.state.subAgents.at(-1).status).toBe('idle');
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'wait_for_agents', agentIds: ['session-child'] }));
        expect(parent.runtime.state.waitingForAgentIds ?? null).toBeNull();
    });

    it('the last cron cycle that leaves the child idle wakes the parent even when it reports quiet', () => {
        const sent = turnEndNotice({ contract: { wakeOn: 'material_change' }, reported: true, cycleOrigin: 'cron',
            result: { type: 'completed', content: 'Final: 136 tests passed.', cycleReport: { status: 'quiet', summary: 'all green' } } });
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain('Final: 136 tests passed.');
    });

    it('a material_change parent sleeps through a quiet cycle with the timer armed and wakes for the final idle quiet cycle', () => {
        const quietResult = { type: 'completed', content: 'nothing new', cycleReport: { status: 'quiet', summary: 'quiet' } };
        // A child that itself sends every cycle (wakeOn any), so the parent's queue alone decides for its material_change record.
        const [armed] = turnEndNotice({ schedule: CRON, contract: { wakeOn: 'any' }, reported: true, cycleOrigin: 'cron', result: quietResult });
        expect(armed).toMatch(/^\[CHILD_UPDATE [^\]]*state=running next=[^\]]*cycle=cron status=quiet/);
        const sleeping = parentDispatch(armed, { status: 'waiting' });
        expect(sleeping.turnStarted, 'a quiet cycle with the timer armed is a heartbeat').toBe(false);
        expect(sleeping.suppressed).toHaveLength(1);
        expect(sleeping.digestLeft).toBe(0);

        const [last] = turnEndNotice({ contract: { wakeOn: 'material_change' }, reported: true, cycleOrigin: 'cron',
            result: { type: 'completed', content: 'Final: 136 tests passed.', cycleReport: { status: 'quiet', summary: 'all green' } } });
        expect(last).toMatch(/^\[CHILD_UPDATE [^\]]*state=idle[^\]]*cycle=cron status=quiet/);
        const woken = parentDispatch(last, { status: 'idle' });
        expect(woken.turnStarted, 'the final idle cycle starts a parent turn').toBe(true);
        expect(woken.suppressed).toHaveLength(0);
    });

    it.each(['idle', 'input_required', 'running', 'waiting'])('a %s child counts toward the sub-agent cap', status => {
        const others = Array.from({ length: MAX_SUB_AGENTS - 1 }, (_, i) => ({ sessionId: `k${i}`, orchId: `session-k${i}`, task: 't', status: 'running' }));
        const parent = parentAfter(null, { status, others });
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'spawn_agent', task: 'one more' }));
        expect(parent.runtime.state.pendingPrompt).toMatch(/spawn_agent failed/);
    });

    it.each([[99, 'allowed'], [100, 'refused']])('with %i live children the next spawn is %s', (live, outcome) => {
        expect(MAX_SUB_AGENTS).toBe(100);
        const others = Array.from({ length: live - 1 }, (_, i) => ({ sessionId: `k${i}`, orchId: `session-k${i}`, task: 't', status: 'running' }));
        const parent = parentAfter(null, { others });
        const spawn = () => parent.drive(handleSubAgentAction(parent.runtime, { type: 'spawn_agent', task: 'one more' }));
        if (outcome === 'allowed') {
            expect(spawn).toThrow('spawn_agent passed the sub-agent cap check');
        } else {
            spawn();
            expect(parent.runtime.state.pendingPrompt).toMatch(/spawn_agent failed — This session already has 100 sub-agents and active Workflows that have not ended, idle ones included \(max 100\)/);
        }
    });

    it('an idle child counts toward the sub-agent cap after its turn-end notice', () => {
        const [notice] = turnEndNotice({ result: { type: 'completed', content: 'done for now' } });
        const others = Array.from({ length: MAX_SUB_AGENTS - 1 }, (_, i) => ({ sessionId: `k${i}`, orchId: `session-k${i}`, task: 't', status: 'running' }));
        const parent = parentAfter(notice, { others, childStatus: { status: 'idle', result: 'done for now' } });
        parent.drive(handleSubAgentAction(parent.runtime, { type: 'spawn_agent', task: 'one more' }));
        expect(parent.runtime.state.pendingPrompt).toMatch(/spawn_agent failed/);
    });

    it('the digest carries 600 characters of the answer with its line breaks', () => {
        const answer = 'Result ID abc123\n' + 'x'.repeat(700);
        const [notice] = turnEndNotice({ result: { type: 'completed', content: answer } });
        const parent = parentAfter(null);
        bufferChildUpdate(parent.runtime, parseChildUpdate(notice), NOW);
        const digest = buildPendingChildDigestSystemPrompt(parent.runtime);
        expect(digest).toContain(`Result: ${answer.slice(0, 600)}`);
        expect(digest).not.toContain(answer.slice(0, 601));
    });

    it('the digest says (no response) for an empty answer', () => {
        const [notice] = turnEndNotice({ result: { type: 'completed', content: '' } });
        const parent = parentAfter(null);
        bufferChildUpdate(parent.runtime, parseChildUpdate(notice), NOW);
        expect(buildPendingChildDigestSystemPrompt(parent.runtime)).toContain('Result: (no response)');
    });

    it('the digest shows the next wake and the cycle summary', () => {
        const [notice] = turnEndNotice({ schedule: CRON, cycleOrigin: 'cron',
            result: { type: 'completed', content: 'full answer', cycleReport: { status: 'material', summary: 'Checks passed' } } });
        const parent = parentAfter(null);
        bufferChildUpdate(parent.runtime, parseChildUpdate(notice), NOW);
        const digest = buildPendingChildDigestSystemPrompt(parent.runtime);
        expect(digest).toContain(`Next wake: ${new Date(NOW + 60_000).toISOString()}`);
        expect(digest).toContain('Cycle summary: Checks passed');
        expect(digest).toContain('Result: full answer');
    });
});
