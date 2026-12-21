/**
 * Freezing 1.0.87 and opening 1.0.88 (preserve error state, record durable
 * session.error, and notify parent on retry exhaustion in handleGenericRetry).
 *
 * At generic retry exhaustion, 1.0.88 sets state.blockedError, yields
 * writeLatestResponse, records one durable session.error event carrying
 * clientMessageIds, and notifies parentSessionId with a failed CHILD_UPDATE.
 * Duroxide compares the order and inputs of durable calls on replay, so 1.0.87
 * is frozen in orchestration_1_0_87/ and in-flight 1.0.87 sessions keep
 * replaying on it.
 *
 * The frozen copy is the live tree of main at bb54dcfc2 with one literal
 * changed: its version ("1.0.87"). Its proxy routing contract is its own copy,
 * ./proxy-contract.ts, never the live orchestration/proxy-contract.ts.
 *
 * Run: node --test test/unit/orchestration-freeze-1-0-87.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
import { DURABLE_SESSION_LATEST_VERSION, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";
import { handleTurnResult as frozenTurnEnd } from "../../dist/orchestration_1_0_87/turn.js";
import { createInitialState as frozenState, deriveOptions as frozenOptions } from "../../dist/orchestration_1_0_87/state.js";
import { handleTurnResult as liveTurnEnd } from "../../dist/orchestration/turn.js";
import { createInitialState as liveState, deriveOptions as liveOptions } from "../../dist/orchestration/state.js";

const SRC = new URL("../../src/", import.meta.url);
const FROZEN = "orchestration_1_0_87";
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

test("the registry keeps 1.0.87 frozen and registers 1.0.89 from the live tree", () => {
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.89");
    const frozen = DURABLE_SESSION_ORCHESTRATION_REGISTRY.filter(entry => entry.version === "1.0.87");
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].handler.name, "durableSessionOrchestration_1_0_87");
    const latest = DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1);
    assert.deepEqual([latest.version, latest.handler.name], ["1.0.89", "durableSessionOrchestration_1_0_89"]);
    assert.notEqual(latest.handler, frozen[0].handler);
    const registry = read("orchestration-registry.ts");
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_87 \} from "\.\/orchestration_1_0_87\/index\.js";/);
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_89 \} from "\.\/orchestration\/index\.js";/);
    assert.match(registry, /\{ version: "1\.0\.87", handler: durableSessionOrchestration_1_0_87 \}/);
    assert.match(registry, /\{ version: DURABLE_SESSION_LATEST_VERSION, handler: durableSessionOrchestration_1_0_89 \}/);
});

test("frozen 1.0.87 names its version as a literal and continues as new to the live latest", () => {
    assert.match(read(`${FROZEN}/runtime.ts`), /^export const CURRENT_ORCHESTRATION_VERSION = "1\.0\.87";$/m);
    const index = read(`${FROZEN}/index.ts`);
    assert.match(index, /latestVersion: DURABLE_SESSION_LATEST_VERSION/);
    assert.match(index, /export function\* durableSessionOrchestration_1_0_87\(/);
});

test("freeze obligation: frozen 1.0.87 routes every proxy with its own literal contract, never the live one", () => {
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
    "agents.ts": "876468fb9493805db1d6c5671826c4f032809927a82c065db1516f262b198ef6",
    "index.ts": "c903ceef222f38192734569e580896fce3a9ad1c7e5e1c93ff31180104392561",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "cb79f6123f3955ff4deda03304b30b8cb4ab38db25c08583b5be807569963b42",
    "proxy-contract.ts": "ba30ecb4405e568da4de5ee171ae8e84d0f4ff9384386547934025ff0d82f851",
    "queue.ts": "30ce5db39a5f994b8d548e492429d4f800ad46d2165d41995d5c3d87cd4a8cdb",
    "runtime.ts": "9663b5850dcdc7bfee113e9eb3d3ce986c0aef54d3b553048fe404608f84fb31",
    "state.ts": "775105f65cd0cccfefa54f41e140d868deff1f7fd20cacd6d7f98db5660cbbf3",
    "turn.ts": "167505a41b728f6ae261992a9a0fe8340c28839f548c836e2729f6e48dd47c0f",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

test("frozen 1.0.87 has exactly its files", () => {
    assert.deepEqual(tsFiles(FROZEN), Object.keys(frozenHashes).sort());
});

for (const [name, hash] of Object.entries(frozenHashes)) {
    test(`frozen 1.0.87 ${name} remains unchanged`, () => {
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

test("frozen 1.0.87 imports only shared modules and its own files", () => {
    const seen = new Set();
    for (const name of tsFiles(FROZEN)) {
        for (const specifier of importsOf(read(`${FROZEN}/${name}`))) {
            assert.ok(frozenImports.includes(specifier), `${name} imports ${specifier}`);
            seen.add(specifier);
        }
    }
    assert.deepEqual([...seen].sort(), [...frozenImports].sort());
});

test("only the registry imports the frozen 1.0.87 copy", () => {
    for (const path of allSourceFiles()) {
        if (path.startsWith(`${FROZEN}/`)) continue;
        for (const specifier of importsOf(read(path))) {
            if (specifier.includes(FROZEN)) assert.equal(path, "orchestration-registry.ts", `${path} imports ${specifier}`);
        }
    }
});

// ─── Replay: generic retry exhaustion order (1.0.87 vs 1.0.88) ──────────────

function exhaustChildTurn(handleTurnResult, createInitialState, deriveOptions) {
    const input = { sessionId: "child", parentSessionId: "parent", config: {}, iteration: 0, retryCount: 2 };
    const options = deriveOptions(input);
    const state = createInitialState(input, options);
    state.retryCount = 2;
    const calls = [];
    const call = (kind, args = {}) => ({ kind, ...args });
    const values = new Map();
    const runtime = {
        input, options, state,
        ctx: {
            traceInfo() {},
            setCustomStatus() {},
            getValue: key => values.get(key) ?? null,
            setValue: (key, value) => values.set(key, value),
            clearValue: key => values.delete(key),
            utcNow: () => call("utcNow"),
        },
        manager: {
            sendToSession: (id, prompt) => call("sendToSession", { id, prompt }),
            recordSessionEvent: (id, events) => call("recordSessionEvent", { id, events }),
            updateCmsState: (id, st, err) => call("updateCmsState", { id, st, err }),
        },
        session: {},
    };
    const generator = handleTurnResult(
        runtime,
        { type: "error", message: "provider melted (HTTP 503)" },
        "work",
        undefined,
        ["cm-exhaust"],
    );
    let next = generator.next();
    for (let n = 0; !next.done && n < 50; n++) {
        calls.push(next.value);
        next = generator.next(next.value.kind === "utcNow" ? 1000 : undefined);
    }
    assert.equal(next.done, true, "the exhaustion path must settle");
    return { calls, blockedError: state.blockedError };
}

test("replay: on retry exhaustion 1.0.87 only updates CMS; 1.0.88 sets blockedError, writes latestResponse, records session.error, and notifies parent", () => {
    const frozen = exhaustChildTurn(frozenTurnEnd, frozenState, frozenOptions);
    const live = exhaustChildTurn(liveTurnEnd, liveState, liveOptions);
    assert.deepEqual(frozen.calls.map(c => c.kind), ["updateCmsState"]);
    assert.equal(frozen.blockedError, undefined);
    assert.deepEqual(live.calls.map(c => c.kind), ["utcNow", "updateCmsState", "recordSessionEvent", "sendToSession"]);
    assert.equal(live.blockedError?.message, "Failed after 3 attempts: provider melted (HTTP 503)");
    const ev = live.calls.find(c => c.kind === "recordSessionEvent").events[0];
    assert.equal(ev.eventType, "session.error");
    assert.deepEqual(ev.data.clientMessageIds, ["cm-exhaust"]);
    const notice = live.calls.find(c => c.kind === "sendToSession").prompt;
    assert.match(notice, /^\[CHILD_UPDATE from=child type=failed iter=0 verdict=failed state=failed\]\nFailed after 3 attempts: provider melted \(HTTP 503\)$/);
});
