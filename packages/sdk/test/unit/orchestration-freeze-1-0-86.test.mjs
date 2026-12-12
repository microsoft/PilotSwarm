/**
 * Freezing 1.0.86 and opening 1.0.87 (a child's lifecycle in its turn-end notice).
 *
 * At a child's turn end, 1.0.87 arms the continuation timer before it notifies the
 * parent, and the notice carries the child's state and next wake. Duroxide compares the
 * order and the inputs of a session's durable calls on replay, so 1.0.86 is frozen in
 * orchestration_1_0_86/ and in-flight 1.0.86 sessions keep replaying on it.
 *
 * The frozen copy is the live tree of main at c0770356 (the PR base, which shipped
 * 1.0.86) with one literal changed: its version ("1.0.86"). Its proxy routing contract is
 * its own copy, ./proxy-contract.ts, never the live orchestration/proxy-contract.ts.
 *
 * Coverage: one turn-end history (a cron child's first answer) is pinned below. This is
 * not a claim that every 1.0.86 history is covered.
 *
 * Run: node --test test/unit/orchestration-freeze-1-0-86.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
import { DURABLE_SESSION_LATEST_VERSION, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";
import { handleTurnResult as frozenTurnEnd } from "../../dist/orchestration_1_0_86/turn.js";
import { createInitialState as frozenState, deriveOptions as frozenOptions } from "../../dist/orchestration_1_0_86/state.js";
import { handleTurnResult as liveTurnEnd } from "../../dist/orchestration/turn.js";
import { createInitialState as liveState, deriveOptions as liveOptions } from "../../dist/orchestration/state.js";

const SRC = new URL("../../src/", import.meta.url);
const FROZEN = "orchestration_1_0_86";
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

/** Every module specifier: static, side-effect and type imports, `export ... from`, and `import()` with a string literal, in either quote. */
function importsOf(text) {
    return ts.preProcessFile(text, true, true).importedFiles.map(file => file.fileName);
}

test("importsOf finds every import form in either quote", () => {
    const sample = [
        `import { a } from "./double.js";`,
        `import b from './single.js';`,
        `import './side-effect.js';`,
        `import "./side-effect-double.js";`,
        `import type { C } from "./type-only.js";`,
        `export { d } from './re-export.js';`,
        `export * from "./star.js";`,
        `import {`,
        `    e,`,
        `} from "./multi-line.js";`,
        `const f = await import('./dynamic.js');`,
        `type G = import("./type-position.js").G;`,
    ].join("\n");
    assert.deepEqual(importsOf(sample).sort(), [
        "./double.js", "./dynamic.js", "./multi-line.js", "./re-export.js", "./side-effect-double.js", "./side-effect.js",
        "./single.js", "./star.js", "./type-only.js", "./type-position.js",
    ]);
});

test("the registry keeps 1.0.86 frozen and registers 1.0.87 from the live tree", () => {
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.87");
    const frozen = DURABLE_SESSION_ORCHESTRATION_REGISTRY.filter(entry => entry.version === "1.0.86");
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].handler.name, "durableSessionOrchestration_1_0_86");
    const latest = DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1);
    assert.deepEqual([latest.version, latest.handler.name], ["1.0.87", "durableSessionOrchestration_1_0_87"]);
    assert.notEqual(latest.handler, frozen[0].handler);
    const registry = read("orchestration-registry.ts");
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_86 \} from "\.\/orchestration_1_0_86\/index\.js";/);
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_87 \} from "\.\/orchestration\/index\.js";/);
    assert.match(registry, /\{ version: "1\.0\.86", handler: durableSessionOrchestration_1_0_86 \}/);
    assert.match(registry, /\{ version: DURABLE_SESSION_LATEST_VERSION, handler: durableSessionOrchestration_1_0_87 \}/);
});

test("frozen 1.0.86 names its version as a literal and continues as new to the live latest", () => {
    assert.match(read(`${FROZEN}/runtime.ts`), /^export const CURRENT_ORCHESTRATION_VERSION = "1\.0\.86";$/m);
    const index = read(`${FROZEN}/index.ts`);
    assert.match(index, /latestVersion: DURABLE_SESSION_LATEST_VERSION/);
    assert.match(index, /export function\* durableSessionOrchestration_1_0_86\(/);
});

test("freeze obligation: frozen 1.0.86 routes every proxy with its own literal contract, never the live one", () => {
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
    "agents.ts": "7f70aad5f7a690e735a7d89a279080a9aa4eb1f43bfd62dc294eab89489fad9c",
    "index.ts": "1d2958b5f74e2819d506bfa5f9237cc8122d49b45a98d025a8613b727d7ba82f",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "f7e66df3ab43db58fe582c97d28a6be625c9cf5fb4141e1fe3cd17fc8a6db364",
    "proxy-contract.ts": "ba30ecb4405e568da4de5ee171ae8e84d0f4ff9384386547934025ff0d82f851",
    "queue.ts": "24bc5edb4bc01798b2c63244c3ffc5451923da56214e29f4110d9c40e7d66803",
    "runtime.ts": "98df4586dab2c3692e0cd7e6864692ed0333689bfe4e0d8fe33ec33ade69e94d",
    "state.ts": "775105f65cd0cccfefa54f41e140d868deff1f7fd20cacd6d7f98db5660cbbf3",
    "turn.ts": "be3b403d2291d657ed1612dfe7bdc0ce85b3108fb30b98348241bde8b84e2643",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

test("frozen 1.0.86 has exactly its files", () => {
    assert.deepEqual(tsFiles(FROZEN), Object.keys(frozenHashes).sort());
});

for (const [name, hash] of Object.entries(frozenHashes)) {
    test(`frozen 1.0.86 ${name} remains unchanged`, () => {
        assert.equal(createHash("sha256").update(read(`${FROZEN}/${name}`)).digest("hex"), hash);
    });
}

/** The modules the frozen copy imports: shared ones and its own files, never the live orchestration or another version. */
const frozenImports = [
    "../activity-routing.js", "../child-notifications.js", "../cron-at.js", "../message-sender.js", "../orchestration-version.js",
    "../prompt-system-context.js", "../provider-budgets.js", "../session-list-timestamps.js", "../session-proxy.js",
    "../turn-control-contract.js", "../types.js", "../wait-affinity.js", "../workflow/agent-ids.js", "../workflow/intake.js",
    "../workspace-check.js", "../workspace.js",
    "./agents.js", "./intake-machine.js", "./intake-state.js", "./intake-wiring.js", "./lifecycle.js", "./proxy-contract.js",
    "./queue.js", "./runtime.js", "./state.js", "./turn.js", "./utils.js", "./workflow-turn-failure.js",
    "node:crypto",
];

test("frozen 1.0.86 imports only shared modules and its own files", () => {
    const seen = new Set();
    for (const name of tsFiles(FROZEN)) {
        for (const specifier of importsOf(read(`${FROZEN}/${name}`))) {
            assert.ok(frozenImports.includes(specifier), `${name} imports ${specifier}`);
            seen.add(specifier);
        }
    }
    assert.deepEqual([...seen].sort(), [...frozenImports].sort());
});

test("only the registry imports the frozen 1.0.86 copy", () => {
    for (const path of allSourceFiles()) {
        if (path.startsWith(`${FROZEN}/`)) continue;
        for (const specifier of importsOf(read(path))) {
            if (specifier.includes(FROZEN)) assert.equal(path, "orchestration-registry.ts", `${path} imports ${specifier}`);
        }
    }
});

// ─── Replay: the order of a cron child's turn end ───────────────────────────
//
// A cron child's turn end sends the parent notice (sendToSession) and arms the next
// cron fire, which reads the clock (utcNow). 1.0.86 sends the notice first and then
// arms the timer; 1.0.87 arms the timer first, so that the notice can name the next
// wake. Duroxide replays these calls in order, so the two versions cannot share a history.

/** Drive one turn end of a cron child and return the durable calls it makes, in order. */
function cronTurnEnd(handleTurnResult, createInitialState, deriveOptions) {
    const input = { sessionId: "child", parentSessionId: "parent", config: {}, iteration: 5,
        cronSchedule: { intervalSeconds: 60, reason: "poll" } };
    const options = deriveOptions(input);
    const calls = [];
    const call = (kind, args = {}) => ({ kind, ...args });
    const runtime = {
        input, options, state: createInitialState(input, options),
        ctx: { traceInfo() {}, setCustomStatus() {}, getValue: () => null, setValue() {}, clearValue() {}, utcNow: () => call("utcNow") },
        manager: {
            sendToSession: (id, prompt) => call("sendToSession", { id, prompt }),
            recordSessionEvent: () => call("recordSessionEvent"),
            updateCmsState: () => call("updateCmsState"),
        },
        session: {},
    };
    const generator = handleTurnResult(runtime, { type: "completed", content: "first answer" }, "work");
    let next = generator.next();
    for (let n = 0; !next.done && n < 50; n++) {
        calls.push(next.value);
        next = generator.next(next.value.kind === "utcNow" ? 1000 : undefined);
    }
    assert.equal(next.done, true, "the turn end must settle");
    return calls;
}

test("replay: at a cron child's turn end 1.0.86 notifies the parent before arming the timer; 1.0.87 after", () => {
    const frozen = cronTurnEnd(frozenTurnEnd, frozenState, frozenOptions);
    const live = cronTurnEnd(liveTurnEnd, liveState, liveOptions);
    // The last utcNow arms the next cron fire.
    assert.deepEqual(frozen.map(c => c.kind), ["utcNow", "sendToSession", "recordSessionEvent", "utcNow"]);
    assert.deepEqual(live.map(c => c.kind), ["utcNow", "recordSessionEvent", "utcNow", "sendToSession"]);
    const notice = calls => calls.find(c => c.kind === "sendToSession").prompt;
    assert.equal(notice(frozen), "[CHILD_UPDATE from=child type=completed iter=5]\nfirst answer");
    assert.equal(notice(live), "[CHILD_UPDATE from=child type=completed iter=5 state=running next=1970-01-01T00:01:01.000Z]\nfirst answer");
});
