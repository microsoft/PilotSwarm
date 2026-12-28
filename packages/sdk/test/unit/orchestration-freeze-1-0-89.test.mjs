/**
 * Freezing 1.0.89 and opening 1.0.90 (merge of main 770919024 into PR 457).
 *
 * Main 770919024 opened 1.0.89: durable typed signals, O(1) KV signal buffering and deduplication, `wait_for_signal`,
 * `wait_for_any` and explicit races (proxy contract "signals-v1"). PR 457 had numbered its own changes 1.0.89 and 1.0.90
 * (the queued session-message recheck; item 17, the regeneration activities carry the request's mode). Main's numbers
 * stay, so main's 1.0.89 is frozen here exactly as main left its live tree, and PR 457's changes are in the live 1.0.90
 * together with main's 1.0.89 changes. Duroxide compares the name and input of every durable call on replay, so
 * in-flight main 1.0.89 sessions keep replaying on this copy; new executions start on 1.0.90.
 *
 * The frozen copy is packages/sdk/src/orchestration/ at release 0.8.28 (25f8b38983fecffb5fb4462294766bd06ff5fbe5) with its version as a
 * literal ("1.0.89") and that import dropped (the same transform as 1.0.88). Each hash below is that file's content;
 * every file but runtime.ts is the 0.8.28 blob (main finished 1.0.89 in place before that release). PR 457's own 1.0.89 (deployed at 9ea21a35b) is not retained: its
 * recorded executions would replay on this copy, so an environment that ran PR 457 builds drains before the upgrade.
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

test("frozen 1.0.89 schedules the regeneration activities without a mode, as main left it; the live 1.0.90 sets one", () => {
    const frozen = read(`${FROZEN}/lifecycle.ts`);
    assert.doesNotMatch(frozen, /requestedMode/);
    const live = read("orchestration/lifecycle.ts");
    assert.match(live, /requestedMode: regen\.distillMode === "llm" \? "llm" : "deterministic"/);
    assert.match(live, /requestedMode: "llm"/);
});

test("freeze obligation: frozen 1.0.89 routes every proxy with its own literal contract, never the live one", () => {
    assert.equal(read(`${FROZEN}/proxy-contract.ts`), "export const LIVE_SESSION_PROXY_CONTRACT = \"signals-v1\";\n");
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

// packages/sdk/src/orchestration/<file> at release 0.8.28 (runtime.ts with its version literal).
const frozenHashes = {
    "agents.ts": "61fc49b358f703b5eef80184bb1b3c3df3c1dafb9b1037f01f84932b30e3b117",
    "index.ts": "623de4115fee67c79d2f08de192b99fe4b86f1cc2918b72bedd1958483949a39",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "6708dc265d7e3c4f15d4ecf6e4e5c52271681b6cc7b70e6a995b3cbd7136ad29",
    "proxy-contract.ts": "2e72d6e598972c7fc2b6685bb9c8c431d987dfdd47221a79d03943fc36aaac4d",
    "queue.ts": "fbdf4b56eed4259c12ccf46170763bc3ba324c74c4fb11af8ee758f98400fea1",
    "runtime.ts": "eb0e269a4fb6e0c300752047d1e4bff84d11ec7243e696baff85aa91d61003b3",
    "signals.ts": "e990a17a08cfce7c92fa0724bbf34f03511c912d17bac3cf7954b980a5677b41",
    "state.ts": "12403e1763e7e59761eeab1256e560117fef8162cd773ddcc3eb920da9c1b46d",
    "turn.ts": "d4def54875adcf4688fecdd8e81ec0e4e711ade9fe1513fd1f5e467421edcb08",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

test("frozen 1.0.89 has exactly its files", () => {
    assert.deepEqual(tsFiles(FROZEN), Object.keys(frozenHashes).sort());
});

for (const [name, hash] of Object.entries(frozenHashes)) {
    test(`frozen 1.0.89 ${name} remains the released 0.8.28 content`, () => {
        assert.equal(createHash("sha256").update(read(`${FROZEN}/${name}`)).digest("hex"), hash);
    });
}

const frozenImports = [
    "../activity-routing.js", "../child-notifications.js", "../cron-at.js", "../message-sender.js", "../orchestration-version.js",
    "../prompt-system-context.js", "../provider-budgets.js", "../session-list-timestamps.js", "../session-proxy.js",
    "../session-signals.js", "../turn-control-contract.js", "../types.js", "../wait-affinity.js", "../workflow/agent-ids.js",
    "../workflow/intake.js", "../workspace-check.js", "../workspace.js",
    "./agents.js", "./intake-machine.js", "./intake-state.js", "./intake-wiring.js", "./lifecycle.js", "./proxy-contract.js",
    "./queue.js", "./runtime.js", "./signals.js", "./state.js", "./turn.js", "./utils.js", "./workflow-turn-failure.js",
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
