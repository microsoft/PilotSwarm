/**
 * Drives the real, compiled session orchestration across continue-as-new on a virtual clock. Every activity is a stub: no
 * model call, no database. The run keeps what a caller can see: the messages that were taken, the turns that were sent, the
 * answers to commands, the commands sent to children, the continue-as-new inputs and how the session ended.
 */
import { DURABLE_SESSION_LATEST_VERSION } from "../../dist/orchestration-version.js";
import { commandResponseKey } from "../../dist/types.js";

const COMMAND_RESPONSE_PREFIX = commandResponseKey("");

export const LATEST = DURABLE_SESSION_LATEST_VERSION;

const handlers = new Map();
async function handlerFor(version) {
    if (!handlers.has(version)) {
        const name = version.replaceAll(".", "_");
        const module = await import(version === LATEST ? "../../dist/orchestration/index.js" : `../../dist/orchestration_${name}/index.js`);
        handlers.set(version, module[`durableSessionOrchestration_${name}`]);
    }
    return handlers.get(version);
}

/** A script step: the armed timer fires before the next message is delivered. */
export const FIRE = { fireTimer: true };
/** A message that arrives after `looks` short looks at the queue found nothing; at once by default. */
export const atOnce = (message, looks = 0) => ({ atOnce: true, looks, message });
/** A script step: this much time passes, and every timer in it fires, before the next message is delivered. */
export const elapse = (ms) => ({ elapseMs: ms });

/**
 * `script` holds messages (delivered in order, each when the session waits, or with `eager` as soon as it looks at its queue)
 * and the steps above. The run ends when the session returns, fails, or waits with nothing left in the script.
 *
 * @param {object[]} script
 * @param {{ start?: object, version?: string, stopAt?: string, turn?: (input: object, log: object) => any,
 *     childStatus?: (nowMs: number, log: object) => string, eager?: boolean, maxExecutions?: number, nowMs?: number, kv?: Map<string, any>,
 *     activityMs?: (name: string, input: object) => number, activity?: (name: string, input: object) => any, status?: (text: string) => void }} [options]
 *   `turn` gives a turn's result, or throws; `stopAt` ends the run at the first continue-as-new to that version. `activityMs` is
 *   how long an activity takes, `clockReadMs` a clock read and `restartMs` a continue-as-new, zero by default; `activity` answers other activities first, or throws.
 */
export async function driveSession(script, options = {}) {
    const { start = {}, version = LATEST, stopAt, turn = () => undefined, childStatus = () => "running", eager = false, maxExecutions = 60, clockReadMs = 0, restartMs = 0, activityMs = () => 0, activity: answer = () => undefined } = options;
    const queue = [...script];
    const kv = options.kv ?? new Map();
    const log = {
        turns: [], answers: [], childCommands: [], inputs: [], events: [], notices: [], taken: [], takenAtMs: [], deleted: [], stopped: [],
        end: null, error: null, input: null, nowMs: options.nowMs ?? 1_800_000_000_000, kv,
    };
    const startedAt = log.nowMs;
    let guid = 0;
    let elapsedUntil = null;
    let input = { sessionId: "session-under-test", config: {}, iteration: 0, blobEnabled: true, idleTimeout: 1800, inputGracePeriod: 30, ...structuredClone(start) };
    let running = version;

    const children = input.subAgents ?? [];
    const activity = (name, payload) => {
        log.nowMs += activityMs(name, payload);
        const given = answer(name, payload);
        if (given !== undefined) return given;
        if (/^runTurn/.test(name)) {
            log.turns.push({
                atMs: log.nowMs - startedAt, prompt: payload.prompt, retryCount: payload.retryCount ?? 0, cycleOrigin: payload.cycleOrigin ?? null,
                clientMessageIds: payload.clientMessageIds ?? [], sender: payload.sender ?? null, bootstrap: payload.bootstrap === true,
                carriedSteers: payload.carriedSteers ?? [], turnKey: payload.snapshot?.turnKey ?? payload.turnKey ?? null,
            });
            const result = turn(payload, log);
            return result ?? { type: "completed", content: "ok", snapshotVersion: 1 };
        }
        if (name === "getWorkerSessionPolicy") return { policy: null, allowedAgentNames: [] };
        if (/^listChildSessions/.test(name)) {
            return JSON.stringify(children.map((child) => ({ ...child, title: child.task, status: childStatus(log.nowMs - startedAt, log, child), isSystem: false })));
        }
        if (/^getSessionStatus/.test(name)) return JSON.stringify({ status: childStatus(log.nowMs - startedAt, log, children.find((child) => child.sessionId === payload.sessionId)) });
        if (name === "sendCommandToSession") log.childCommands.push({ atMs: log.nowMs - startedAt, sessionId: payload.sessionId, cmd: payload.command.cmd, id: payload.command.id });
        if (name === "sendToSession") log.notices.push({ sessionId: payload.sessionId, prompt: payload.prompt ?? payload.message });
        if (name === "recordSessionEvent") log.events.push(...(payload.events ?? []));
        if (name === "loadKnowledgeIndex") return { skills: [], asks: [] };
        if (name === "getOrchestrationStats") return { historySizeBytes: 0 };
        if (name === "getDescendantSessionIds") return children.map((child) => child.sessionId);
        if (name === "deleteSession") log.deleted.push(payload.sessionId);
        // These two requests cancel the orchestration of the session they name, and so its running turn.
        if (name === "cancelSession" || (name === "deleteSession" && !payload.skipOrchestrationCancel)) log.stopped.push(payload.sessionId);
        return null;
    };

    for (let execution = 1; execution <= maxExecutions; execution += 1) {
        const task = (effect) => ({ ...effect, withTag() { return this; } });
        const call = (name, payload) => task({ activity: name, payload: structuredClone(payload) });
        const base = {
            utcNow: () => ({ now: true }), newGuid: () => ({ guid: true }),
            getValue: (key) => kv.get(key) ?? null,
            setValue: (key, value) => {
                kv.set(key, value);
                if (key.startsWith(COMMAND_RESPONSE_PREFIX)) log.answers.push({ atMs: log.nowMs - startedAt, ...JSON.parse(value) });
            },
            clearValue: (key) => void kv.delete(key),
            setCustomStatus: (text) => options.status?.(text),
            scheduleTimer: (ms) => ({ timer: ms }), dequeueEvent: () => ({ dequeue: true }), race: (...sides) => ({ race: sides }),
            scheduleActivity: call, scheduleActivityOnSession: (name, payload) => call(name, payload),
            continueAsNewVersioned: (next, to) => ({ next: structuredClone(next), to }),
        };
        const ctx = new Proxy(base, { get: (target, key) => target[key] ?? (() => undefined) });
        const generator = (await handlerFor(running))(ctx, structuredClone(input));
        /**
         * What ends a wait of `ms` for a message (null: a wait without end): the message, null when the timer comes first, or
         * undefined when the script is over.
         */
        const messageBefore = (ms) => {
            const looksOnly = ms !== null && ms <= 1000;
            const timerAt = ms === null ? Infinity : log.nowMs + ms;
            for (;;) {
                const first = queue[0];
                if (first === undefined) return looksOnly ? null : undefined;
                if (first.elapseMs !== undefined) {
                    elapsedUntil ??= log.nowMs + first.elapseMs;
                    if (timerAt <= elapsedUntil) return null;
                    log.nowMs = Math.max(log.nowMs, elapsedUntil);
                    elapsedUntil = null;
                    queue.shift();
                } else if (first.fireTimer) {
                    if (looksOnly) return null;
                    queue.shift();
                    if (ms !== null) return null;
                } else if (looksOnly && !(first.atOnce ? first.looks-- <= 0 : eager)) return null;
                else return queue.shift().message ?? first;
            }
        };
        let step;
        let resume = () => generator.next();
        for (;;) {
            try { step = resume(); } catch (error) { return Object.assign(log, { end: "failed", error, input }); }
            if (step.done) return Object.assign(log, { end: step.value, input });
            const effect = step.value;
            if (effect.next) break;
            let value;
            let thrown = null;
            if (effect.now) {
                value = log.nowMs;
                log.nowMs += clockReadMs;
            }
            else if (effect.guid) value = `00000000-0000-4000-8000-${String(++guid).padStart(12, "0")}`;
            else if (effect.activity) { try { value = activity(effect.activity, effect.payload); } catch (error) { thrown = error; } }
            else if (effect.timer !== undefined) log.nowMs += effect.timer;
            else if (effect.dequeue || effect.race) {
                const queueSide = effect.race?.findIndex((side) => side.dequeue);
                const timerSide = effect.race?.findIndex((side) => side.timer !== undefined);
                const ms = effect.race ? effect.race[timerSide].timer : null;
                const timerAt = log.nowMs + ms;
                const message = messageBefore(ms);
                if (message === undefined) return Object.assign(log, { end: "waiting", input, waitMs: ms });
                if (message !== null) {
                    log.taken.push(message);
                    log.takenAtMs.push(log.nowMs - startedAt);
                }
                if (message === null) {
                    log.nowMs = timerAt;
                    value = { index: timerSide };
                } else value = effect.race ? { index: queueSide, value: JSON.stringify(message) } : JSON.stringify(message);
            } else throw new Error(`the driver does not know this effect: ${JSON.stringify(effect)}`);
            resume = thrown ? () => generator.throw(thrown) : () => generator.next(value);
        }
        input = step.value.next;
        running = step.value.to;
        log.inputs.push(input);
        log.nowMs += restartMs;
        if (stopAt === running) return Object.assign(log, { end: "handed over", input });
    }
    return Object.assign(log, { end: "execution limit", input });
}
