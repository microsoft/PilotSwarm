/**
 * Freezing 1.0.89 and opening 1.0.90 (item 17: the regeneration activities carry the request's mode).
 *
 * 1.0.90 adds `requestedMode` to the inputs of runRegenSpawnDistiller and runRegenDistill. Duroxide compares the name
 * and input of every durable call on replay, so a 1.0.89 execution recorded before that change must keep replaying on
 * the 1.0.89 schedule: 1.0.89 is frozen in orchestration_1_0_89/ and in-flight 1.0.89 sessions keep replaying on it;
 * new executions start on 1.0.90.
 *
 * The frozen copy is the tree deployed as 1.0.89, packages/sdk/src/orchestration/ at
 * 9ea21a35b1a94d2e7a71ec9eaa3c1a981cb8de36, with its version as a literal ("1.0.89") and that import dropped (the
 * same transform as 1.0.88). Each hash below is that file's content; every file but runtime.ts is the 9ea21a35b blob.
 *
 * Run: node --test test/unit/orchestration-freeze-1-0-89.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
import { DURABLE_SESSION_LATEST_VERSION, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";

const SRC = new URL("../../src/", import.meta.url);
const FROZEN = "orchestration_1_0_89";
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
const importsOf = text => ts.preProcessFile(text, true, true).importedFiles.map(file => file.fileName);

test("the registry keeps 1.0.89 frozen and registers 1.0.90 from the live tree", () => {
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.90");
    const frozen = DURABLE_SESSION_ORCHESTRATION_REGISTRY.filter(entry => entry.version === "1.0.89");
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].handler.name, "durableSessionOrchestration_1_0_89");
    const latest = DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1);
    assert.deepEqual([latest.version, latest.handler.name], ["1.0.90", "durableSessionOrchestration_1_0_90"]);
    assert.notEqual(latest.handler, frozen[0].handler);
    const registry = read("orchestration-registry.ts");
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_89 \} from "\.\/orchestration_1_0_89\/index\.js";/);
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_90 \} from "\.\/orchestration\/index\.js";/);
    assert.match(registry, /\{ version: "1\.0\.89", handler: durableSessionOrchestration_1_0_89 \}/);
    assert.match(registry, /\{ version: DURABLE_SESSION_LATEST_VERSION, handler: durableSessionOrchestration_1_0_90 \}/);
});

test("frozen 1.0.89 names its version as a literal and continues as new to the live latest", () => {
    assert.match(read(`${FROZEN}/runtime.ts`), /^export const CURRENT_ORCHESTRATION_VERSION = "1\.0\.89";$/m);
    const index = read(`${FROZEN}/index.ts`);
    assert.match(index, /latestVersion: DURABLE_SESSION_LATEST_VERSION/);
    assert.match(index, /export function\* durableSessionOrchestration_1_0_89\(/);
});

test("frozen 1.0.89 schedules the regeneration activities without a mode, as deployed; the live 1.0.90 sets one", () => {
    const frozen = read(`${FROZEN}/lifecycle.ts`);
    assert.doesNotMatch(frozen, /requestedMode/);
    const live = read("orchestration/lifecycle.ts");
    assert.match(live, /requestedMode: regen\.distillMode === "llm" \? "llm" : "deterministic"/);
    assert.match(live, /requestedMode: "llm"/);
});

test("freeze obligation: frozen 1.0.89 routes every proxy with its own literal contract, never the live one", () => {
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

// packages/sdk/src/orchestration/<file> at 9ea21a35b (runtime.ts with its version literal).
const frozenHashes = {
    "agents.ts": "9688f9669b1854e0e96d68bbb19f7e9789d8c8efb89169b5ed2525a0c7c9801b",
    "index.ts": "fed1d0604cd6cc564d6a3c8e1576c6c16567f29af29bccf0bb38ae1073a77a0c",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "6555a168ee8e3bd6ff0d93d7f40da50e761eb6ac2cbe82b34672109e71956751",
    "proxy-contract.ts": "ba30ecb4405e568da4de5ee171ae8e84d0f4ff9384386547934025ff0d82f851",
    "queue.ts": "57db4eb59f5eb2a54916229df3ea752df7bd4fc0ef5b23ab98336349701ac2f9",
    "runtime.ts": "96aa35f55dd31c18cd8c925af5cec82d4d7646fe094d712be91b83c0b75dd34a",
    "session-message-gate.ts": "7ec211ad92cd7f0b92871bbd26ff762f07fb34ff1b2a197d7117b3b75001bcef",
    "state.ts": "cd4600ad74a2c8da03ef1b95a2aabe1e54920f8196db58740949843a7738e3d1",
    "turn.ts": "7acfe30be057b6022517fcc0e776ceb492f67ad27a830f975315d65c322d583c",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

test("frozen 1.0.89 has exactly its files", () => {
    assert.deepEqual(tsFiles(FROZEN), Object.keys(frozenHashes).sort());
});

for (const [name, hash] of Object.entries(frozenHashes)) {
    test(`frozen 1.0.89 ${name} remains the deployed 9ea21a35b content`, () => {
        assert.equal(createHash("sha256").update(read(`${FROZEN}/${name}`)).digest("hex"), hash);
    });
}

const frozenImports = [
    "../activity-routing.js", "../child-notifications.js", "../cron-at.js", "../message-sender.js", "../orchestration-version.js",
    "../prompt-system-context.js", "../provider-budgets.js", "../session-list-timestamps.js", "../session-message-admission.js",
    "../session-proxy.js", "../turn-control-contract.js", "../types.js", "../wait-affinity.js", "../workflow/agent-ids.js",
    "../workflow/intake.js", "../workspace-check.js", "../workspace.js",
    "./agents.js", "./intake-machine.js", "./intake-state.js", "./intake-wiring.js", "./lifecycle.js", "./proxy-contract.js",
    "./queue.js", "./runtime.js", "./session-message-gate.js", "./state.js", "./turn.js", "./utils.js", "./workflow-turn-failure.js",
    "node:crypto",
];

test("frozen 1.0.89 imports only shared modules and its own files", () => {
    const seen = new Set();
    for (const name of tsFiles(FROZEN)) {
        for (const specifier of importsOf(read(`${FROZEN}/${name}`))) {
            assert.ok(frozenImports.includes(specifier), `${name} imports ${specifier}`);
            seen.add(specifier);
        }
    }
    assert.deepEqual([...seen].sort(), [...frozenImports].sort());
});

test("only the registry imports the frozen 1.0.89 copy", () => {
    for (const path of allSourceFiles()) {
        if (path.startsWith(`${FROZEN}/`)) continue;
        for (const specifier of importsOf(read(path))) {
            if (specifier.includes(FROZEN)) assert.equal(path, "orchestration-registry.ts", `${path} imports ${specifier}`);
        }
    }
});
