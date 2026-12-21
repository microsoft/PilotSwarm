/**
 * Freezing 1.0.88 and opening 1.0.89 (durable typed signals, O(1) KV signal
 * buffering/deduplication, `wait_for_signal`, and `wait_for_any`).
 *
 * The frozen copy is the live tree of main at a8a2e2fc3 with one literal
 * changed: its version ("1.0.88"). Its proxy routing contract is its own copy,
 * ./proxy-contract.ts ("tool-composition-v1"), never the live
 * orchestration/proxy-contract.ts ("signals-v1").
 *
 * Run: node --test test/unit/orchestration-freeze-1-0-88.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
import { DURABLE_SESSION_LATEST_VERSION, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";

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

test("the registry keeps 1.0.88 frozen and registers 1.0.89 from the live tree", () => {
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.89");
    const frozen = DURABLE_SESSION_ORCHESTRATION_REGISTRY.filter(entry => entry.version === "1.0.88");
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].handler.name, "durableSessionOrchestration_1_0_88");
    const latest = DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1);
    assert.deepEqual([latest.version, latest.handler.name], ["1.0.89", "durableSessionOrchestration_1_0_89"]);
    assert.notEqual(latest.handler, frozen[0].handler);
    const registry = read("orchestration-registry.ts");
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_88 \} from "\.\/orchestration_1_0_88\/index\.js";/);
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_89 \} from "\.\/orchestration\/index\.js";/);
    assert.match(registry, /\{ version: "1\.0\.88", handler: durableSessionOrchestration_1_0_88 \}/);
    assert.match(registry, /\{ version: DURABLE_SESSION_LATEST_VERSION, handler: durableSessionOrchestration_1_0_89 \}/);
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
