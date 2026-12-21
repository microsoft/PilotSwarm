/**
 * Freezing 1.0.88. Main (770919024) and PR 457 froze the same released tree, byte for byte; each opened its own
 * next version, and the merge of main 770919024 into PR 457 keeps both:
 * - main opened 1.0.89 (durable typed signals, O(1) KV signal buffering/deduplication, `wait_for_signal`,
 *   `wait_for_any`); it is frozen in orchestration_1_0_89/ (orchestration-freeze-1-0-89.test.mjs);
 * - PR 457 rechecks each queued session message for its recipient in an activity (recheckSessionMessage) at its
 *   arrival, and again at its release (the FIFO dispatch, the carried pending prompt and every owed retry), each a
 *   fresh call. A refused message is dropped with nothing recorded on the recipient. In the merged tree this is
 *   live 1.0.90 (PR 457 had numbered it 1.0.89 before the merge).
 * Duroxide compares the order and inputs of durable calls on replay, so 1.0.88 is frozen in orchestration_1_0_88/
 * and in-flight 1.0.88 sessions keep replaying on it.
 *
 * The frozen copy is the released tree (v0.8.26; main's live tree at a8a2e2fc3) with its version as a literal
 * ("1.0.88") and that import dropped. Its proxy routing contract is its own copy, ./proxy-contract.ts
 * ("tool-composition-v1"), never the live orchestration/proxy-contract.ts.
 *
 * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla
 * Run: node --test test/unit/orchestration-freeze-1-0-88.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
import { DURABLE_SESSION_LATEST_VERSION, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";
import { createInitialState as frozenState, deriveOptions as frozenOptions } from "../../dist/orchestration_1_0_88/state.js";
import { decide as frozenDecide, drain as frozenDrain } from "../../dist/orchestration_1_0_88/queue.js";
import { decide as liveDecide, drain as liveDrain } from "../../dist/orchestration/queue.js";
import { sessionMessageAdmissionId } from "../../dist/session-messages.js";
import { createInitialState as liveState, deriveOptions as liveOptions } from "../../dist/orchestration/state.js";

const SRC = new URL("../../src/", import.meta.url);
const FROZEN = "orchestration_1_0_88";
const read = name => readFileSync(new URL(name, SRC), "utf8").replace(/\r\n/g, "\n");
const tsFiles = dir => readdirSync(new URL(`${dir}/`, SRC)).filter(name => name.endsWith(".ts")).sort();

function allSourceFiles(dir = "") {
    const out = [];
    for (const name of readdirSync(new URL(dir || ".", SRC))) {
        const path = dir ? `${dir}/${name}` : name;
        if (statSync(new URL(path, SRC)).isDirectory()) out.push(...allSourceFiles(path));
        else if (name.endsWith(".ts")) out.push(path);
    }
    return out;
}

function importsOf(text) {
    return ts.preProcessFile(text, true, true).importedFiles.map(file => file.fileName);
}

test("the registry keeps 1.0.88 frozen and registers 1.0.90 from the live tree", () => {
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.90");
    const frozen = DURABLE_SESSION_ORCHESTRATION_REGISTRY.filter(entry => entry.version === "1.0.88");
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].handler.name, "durableSessionOrchestration_1_0_88");
    const latest = DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1);
    assert.deepEqual([latest.version, latest.handler.name], ["1.0.90", "durableSessionOrchestration_1_0_90"]);
    assert.notEqual(latest.handler, frozen[0].handler);
    const registry = read("orchestration-registry.ts");
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_88 \} from "\.\/orchestration_1_0_88\/index\.js";/);
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_90 \} from "\.\/orchestration\/index\.js";/);
    assert.match(registry, /\{ version: "1\.0\.88", handler: durableSessionOrchestration_1_0_88 \}/);
    assert.match(registry, /\{ version: DURABLE_SESSION_LATEST_VERSION, handler: durableSessionOrchestration_1_0_90 \}/);
});

test("frozen 1.0.88 names its version as a literal and continues as new to the live latest", () => {
    assert.match(read(`${FROZEN}/runtime.ts`), /^export const CURRENT_ORCHESTRATION_VERSION = "1\.0\.88";$/m);
    const index = read(`${FROZEN}/index.ts`);
    assert.match(index, /latestVersion: DURABLE_SESSION_LATEST_VERSION/);
    assert.match(index, /export function\* durableSessionOrchestration_1_0_88\(/);
});

test("freeze obligation: frozen 1.0.88 routes every proxy with its own literal contract, never the live one", () => {
    assert.equal(read(`${FROZEN}/proxy-contract.ts`), "export const LIVE_SESSION_PROXY_CONTRACT = \"tool-composition-v1\";\n");
    let proxies = 0;
    for (const name of tsFiles(FROZEN)) {
        const text = read(`${FROZEN}/${name}`);
        for (const specifier of importsOf(text).filter(s => s.includes("proxy-contract"))) {
            assert.equal(specifier, "./proxy-contract.js", `${name} imports ${specifier}`);
        }
        const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
        const visit = node => {
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
                const argumentIndex = node.expression.text === "createSessionProxy" ? 4
                    : node.expression.text === "createSessionManagerProxy" ? 1 : null;
                if (argumentIndex !== null) {
                    proxies++;
                    assert.equal(node.arguments[argumentIndex]?.getText(source), "LIVE_SESSION_PROXY_CONTRACT",
                        `${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    assert.equal(proxies, 8, "seven session proxies and one manager proxy");
});

const frozenHashes = {
    "agents.ts": "9688f9669b1854e0e96d68bbb19f7e9789d8c8efb89169b5ed2525a0c7c9801b",
    "index.ts": "4be569354b8b66e0172f23f7ec3e13792308b9e0b37a16c5d4fb8b6a0636dd68",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "cb79f6123f3955ff4deda03304b30b8cb4ab38db25c08583b5be807569963b42",
    "proxy-contract.ts": "ba30ecb4405e568da4de5ee171ae8e84d0f4ff9384386547934025ff0d82f851",
    "queue.ts": "17c5d7a79cb316514b4392905eb69995646f74a796c803bbaf466dcd92df8253",
    "runtime.ts": "5fdf0f0561e94c559c5d3082ed0bbd1a8d251cdb9717eeb25570e4da67ab11d7",
    "state.ts": "a756749b169d3de303e217306c9c56eddfd7c04d3a6f8c8c83051099ec8b3c19",
    "turn.ts": "8f4efb227dcae084a2fc97927235492094af15199210a9f12166b6645fc0a32a",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

test("frozen 1.0.88 has exactly its files", () => {
    assert.deepEqual(tsFiles(FROZEN), Object.keys(frozenHashes).sort());
});

for (const [name, hash] of Object.entries(frozenHashes)) {
    test(`frozen 1.0.88 ${name} remains unchanged`, () => {
        assert.equal(createHash("sha256").update(read(`${FROZEN}/${name}`)).digest("hex"), hash);
    });
}

const frozenImports = [
    "../activity-routing.js", "../child-notifications.js", "../cron-at.js", "../message-sender.js", "../orchestration-version.js",
    "../prompt-system-context.js", "../provider-budgets.js", "../session-list-timestamps.js", "../session-proxy.js",
    "../turn-control-contract.js", "../types.js", "../wait-affinity.js", "../workflow/agent-ids.js", "../workflow/intake.js",
    "../workspace-check.js", "../workspace.js",
    "./agents.js", "./intake-machine.js", "./intake-state.js", "./intake-wiring.js", "./lifecycle.js", "./proxy-contract.js",
    "./queue.js", "./runtime.js", "./state.js", "./turn.js", "./utils.js", "./workflow-turn-failure.js",
    "node:crypto",
];

test("frozen 1.0.88 imports only shared modules and its own files", () => {
    const seen = new Set();
    for (const name of tsFiles(FROZEN)) {
        for (const specifier of importsOf(read(`${FROZEN}/${name}`))) {
            assert.ok(frozenImports.includes(specifier), `${name} imports ${specifier}`);
            seen.add(specifier);
        }
    }
    assert.deepEqual([...seen].sort(), [...frozenImports].sort());
});

test("only the registry imports the frozen 1.0.88 copy", () => {
    for (const path of allSourceFiles()) {
        if (path.startsWith(`${FROZEN}/`)) continue;
        for (const specifier of importsOf(read(path))) {
            if (specifier.includes(FROZEN)) assert.equal(path, "orchestration-registry.ts", `${path} imports ${specifier}`);
        }
    }
});

// ─── Replay: a queued session message (1.0.88 vs live 1.0.90) ─────────────────────

const SELF = "recipient-session";
const PEER = "11111111-2222-3333-4444-555555555555";
const REQUEST = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const HEADER = `[SESSION_MESSAGE request_id=${REQUEST} from=${PEER} subject=hello]\nRequest body:\nthe secret plan`;
const SENDER = { kind: "agent", sessionId: PEER, display: "peer" };

/** A runtime on a fake context: every durable call is yielded as { kind, ... } and answered by `answer`. */
function fakeRuntime(createInitialState, deriveOptions, setup = () => {}) {
    const input = { sessionId: SELF, config: {}, iteration: 0 };
    const options = deriveOptions(input);
    const state = createInitialState(input, options);
    const values = new Map();
    const token = kind => (...args) => ({ kind, args });
    const ctx = new Proxy({
        traceInfo() {}, traceWarn() {}, traceError() {}, setCustomStatus() {},
        getValue: key => values.get(key) ?? null,
        setValue: (key, value) => values.set(key, value),
        clearValue: key => values.delete(key),
        utcNow: token("utcNow"), newGuid: token("newGuid"), race: token("race"),
        dequeueEvent: token("dequeueEvent"), scheduleTimer: token("scheduleTimer"),
    }, { get: (target, name) => (name in target ? target[name] : token(`ctx.${String(name)}`)) });
    const proxy = prefix => new Proxy({}, { get: (_, name) => (input0) => ({ kind: `${prefix}${String(name)}`, input: input0 }) });
    const runtime = { input, options, state, ctx, manager: proxy(""), session: proxy("session."), turnsStarted: 0 };
    setup(runtime, values);
    return { runtime, values };
}

function drive(generator, answer) {
    const calls = [];
    let next = generator.next();
    for (let n = 0; !next.done && n < 400; n++) {
        calls.push(next.value);
        next = generator.next(answer(next.value));
    }
    assert.equal(next.done, true, "the step must settle");
    return { calls, result: next.value };
}

const answerWith = (recheck) => (call) => {
    if (call?.kind === "race") return { index: 1, value: null };
    if (call?.kind === "utcNow") return 1_000;
    if (call?.kind === "newGuid") return "00000000-0000-0000-0000-000000000000";
    if (call?.kind === "recheckSessionMessage") return recheck(call.input);
    return undefined;
};
const fifoItems = values => [...values.entries()].filter(([key]) => key.startsWith("fifo.")).flatMap(([, raw]) => JSON.parse(raw));
const rechecks = calls => calls.filter(call => call?.kind === "recheckSessionMessage").map(call => call.input);
const recipientEvents = calls => calls.filter(call => call?.kind === "recordSessionEvent");
const turns = calls => calls.filter(call => /^session\.runTurn/.test(call?.kind ?? ""));

test("replay: 1.0.88 queues a session message with no recheck; 1.0.90 rechecks it on arrival and drops a refused one with nothing on the recipient", () => {
    const message = { prompt: HEADER, sender: SENDER, clientMessageIds: [sessionMessageAdmissionId("request", PEER)] };
    const frozen = fakeRuntime(frozenState, frozenOptions, runtime => { runtime.state.legacyPendingMessage = message; });
    const frozenRun = drive(frozenDrain(frozen.runtime), answerWith(() => { throw new Error("1.0.88 never rechecks"); }));
    assert.deepEqual(rechecks(frozenRun.calls), []);
    assert.equal(fifoItems(frozen.values).length, 1, "1.0.88 queues it as before");

    const refused = fakeRuntime(liveState, liveOptions, runtime => { runtime.state.legacyPendingMessage = message; });
    const refusedRun = drive(liveDrain(refused.runtime), answerWith(() => ({ allow: false, reason: "SESSION_MESSAGE_REFUSED" })));
    assert.deepEqual(rechecks(refusedRun.calls).map(input => [input.stage, input.provenOlder, input.recipientSessionId]), [["arrival", false, SELF]]);
    assert.deepEqual(fifoItems(refused.values), [], "nothing queued");
    assert.deepEqual(recipientEvents(refusedRun.calls), [], "nothing recorded on the recipient");
    assert.equal(JSON.stringify(refused.runtime.state).includes("the secret plan"), false, "no text kept in state");

    const allowed = fakeRuntime(liveState, liveOptions, runtime => { runtime.state.legacyPendingMessage = message; });
    drive(liveDrain(allowed.runtime), answerWith(() => ({ allow: true })));
    const [queued] = fifoItems(allowed.values);
    assert.deepEqual(queued.clientMessageIds, message.clientMessageIds, "the admission rides into the FIFO");
});

test("replay: 1.0.90 rechecks again at release with a fresh call (an arrival allow is never reused) and runs no turn for a refused one", () => {
    const message = { prompt: HEADER, sender: SENDER, clientMessageIds: [sessionMessageAdmissionId("send", PEER)] };
    const live = fakeRuntime(liveState, liveOptions, runtime => { runtime.state.legacyPendingMessage = message; });
    const arrival = drive(liveDrain(live.runtime), answerWith(() => ({ allow: true })));
    assert.equal(rechecks(arrival.calls).length, 1);
    // The policy changed after the arrival check: the release refuses.
    const release = drive(liveDecide(live.runtime), answerWith(() => ({ allow: false, reason: "SESSION_MESSAGE_REFUSED" })));
    assert.deepEqual(rechecks(release.calls).map(input => input.stage), ["release"]);
    assert.equal(release.result, true);
    assert.deepEqual(turns(release.calls), [], "no turn ran");
    assert.deepEqual(recipientEvents(release.calls), [], "nothing recorded on the recipient");
    assert.deepEqual(fifoItems(live.values), [], "the refused item is gone");
});

test("replay: 1.0.90 rechecks every owed retry of a session message; a refused retry runs no turn", () => {
    const retry = {
        prompt: HEADER, bootstrap: false, requiredTool: null, clientMessageIds: [sessionMessageAdmissionId("send", PEER)], cycleOrigin: null,
        sender: SENDER, attachments: [], promptRecorded: false, retryCount: 1, thrownTurnKey: null,
    };
    const live = fakeRuntime(liveState, liveOptions, runtime => { runtime.state.ownedRetry = retry; });
    const run = drive(liveDecide(live.runtime), answerWith(() => ({ allow: false, reason: "SESSION_MESSAGE_CONFIGURATION_CHANGED" })));
    assert.deepEqual(rechecks(run.calls).map(input => input.stage), ["release"]);
    assert.deepEqual(turns(run.calls), []);
    assert.equal(live.runtime.state.ownedRetry, null);
});

test("replay: a message without an admission is refused on arrival at 1.0.90, and rechecked as proven older when an older execution carried it", () => {
    const legacy = { prompt: HEADER, sender: SENDER };
    const arrival = fakeRuntime(liveState, liveOptions, runtime => { runtime.state.legacyPendingMessage = legacy; });
    const arrived = drive(liveDrain(arrival.runtime), answerWith(input => (input.provenOlder ? { allow: true } : { allow: false, reason: "SESSION_MESSAGE_ADMISSION_MISSING" })));
    assert.deepEqual(rechecks(arrived.calls).map(input => [input.stage, input.provenOlder]), [["arrival", false]]);
    assert.deepEqual(fifoItems(arrival.values), []);
    // An item a 1.0.88 execution left in the FIFO.
    const carried = fakeRuntime(liveState, liveOptions, (runtime, values) => {
        values.set("fifo.0", JSON.stringify([{ kind: "prompt", prompt: HEADER, bootstrap: false, sender: SENDER }]));
    });
    const released = drive(liveDecide(carried.runtime), answerWith(() => ({ allow: false, reason: "SESSION_MESSAGE_REFUSED" })));
    assert.deepEqual(rechecks(released.calls).map(input => [input.stage, input.provenOlder]), [["release", true]]);
    assert.deepEqual(turns(released.calls), []);
    // An ordinary agent prompt is never rechecked.
    const plain = fakeRuntime(liveState, liveOptions, runtime => { runtime.state.legacyPendingMessage = { prompt: "do the work", sender: SENDER }; });
    assert.deepEqual(rechecks(drive(liveDrain(plain.runtime), answerWith(() => ({ allow: false }))).calls), []);
});
