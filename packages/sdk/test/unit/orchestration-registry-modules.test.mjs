/**
 * Formal audit R1 (pse/wfv2/formal/latest-1083): every registered session orchestration version resolves to its own
 * module, exactly. 1.0.82 is the frozen copy (orchestration_1_0_82/, which names itself "1.0.82" and stamps that literal
 * as a continue-as-new's source version; audit R2); 1.0.83, the latest, is the live tree (orchestration/). Registering
 * the live tree's code under 1.0.82, or 1.0.82's under the latest, would hand in-flight histories the wrong handler.
 *
 * Run: node --test test/unit/orchestration-registry-modules.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
    DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION,
    DURABLE_SESSION_LATEST_VERSION,
    DURABLE_SESSION_RETIRED_MAX_VERSION,
    DURABLE_SESSION_RETIRED_MIN_VERSION,
} from "../../dist/orchestration-version.js";
import {
    DURABLE_SESSION_ORCHESTRATION_REGISTRY,
    DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS,
} from "../../dist/orchestration-registry.js";

const DIST = new URL("../../dist/", import.meta.url);
const SRC = new URL("../../src/", import.meta.url);

/** The module a version's code lives in: the live tree for the latest; else its own file (to 1.0.51) or directory. */
function moduleOf(version) {
    if (version === DURABLE_SESSION_LATEST_VERSION) return "orchestration/index.js";
    const name = `orchestration_${version.replaceAll(".", "_")}`;
    return existsSync(new URL(`${name}/index.js`, DIST)) ? `${name}/index.js` : `${name}.js`;
}

test("each registered version is its own module's handler, exactly; the latest (1.0.89) is the live tree", async () => {
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.89");
    assert.equal(DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION, "1.0.82");
    const versions = DURABLE_SESSION_ORCHESTRATION_REGISTRY.map(entry => entry.version);
    assert.deepEqual(versions, ["1.0.82", "1.0.83", "1.0.84", "1.0.85", "1.0.86", "1.0.87", "1.0.88", "1.0.89"]);
    assert.equal(new Set(versions).size, versions.length, "no version is registered twice");
    assert.equal(versions.at(-1), DURABLE_SESSION_LATEST_VERSION);
    for (const { version, handler } of DURABLE_SESSION_ORCHESTRATION_REGISTRY) {
        const name = `durableSessionOrchestration_${version.replaceAll(".", "_")}`;
        const mod = await import(new URL(moduleOf(version), DIST).href);
        assert.equal(handler, mod[name], `${version} is ${moduleOf(version)}'s ${name}`);
        assert.equal(handler.name, name, version);
    }
    const frozen = await import(new URL("orchestration_1_0_82/index.js", DIST).href);
    const live = await import(new URL("orchestration/index.js", DIST).href);
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.find(entry => entry.version === "1.0.82").handler, frozen.durableSessionOrchestration_1_0_82);
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1).handler, live.durableSessionOrchestration_1_0_89);
    assert.equal("durableSessionOrchestration_1_0_82" in live, false, "the live tree is not 1.0.82");

    const sentinelVersions = DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS.map(entry => entry.version);
    assert.equal(sentinelVersions[0], DURABLE_SESSION_RETIRED_MIN_VERSION);
    assert.equal(sentinelVersions.at(-1), DURABLE_SESSION_RETIRED_MAX_VERSION);
    assert.equal(sentinelVersions.length, 56, "1.0.26..1.0.81 inclusive = 56 retired sentinels");
    for (const v of sentinelVersions) {
        assert.equal(versions.includes(v), false, `retired sentinel ${v} must not overlap active registry`);
    }
});

test("audit R2: frozen 1.0.82 names itself with the literal 1.0.82 and stamps it as a continue-as-new's source version", () => {
    assert.match(readFileSync(new URL("orchestration_1_0_82/runtime.ts", SRC), "utf8"), /^export const CURRENT_ORCHESTRATION_VERSION = "1\.0\.82";$/m);
    assert.match(readFileSync(new URL("orchestration_1_0_82/lifecycle.ts", SRC), "utf8"), /canInput\.sourceOrchestrationVersion = runtime\.versions\.currentVersion;/);
    assert.match(readFileSync(new URL("orchestration_1_0_82/index.ts", SRC), "utf8"), /currentVersion: CURRENT_ORCHESTRATION_VERSION,/);
});

// Released main's immutable 1.0.86 closure.
const frozen86Hashes = {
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

for (const [name, hash] of Object.entries(frozen86Hashes)) {
    test(`released 1.0.86 ${name} is pinned and never imports a live generator`, () => {
        const text = readFileSync(new URL(`orchestration_1_0_86/${name}`, SRC), "utf8").replace(/\r\n/g, "\n");
        assert.equal(createHash("sha256").update(text).digest("hex"), hash);
        assert.doesNotMatch(text, /from ["']\.\.\/orchestration\//);
    });
}

// Main 498c7bf0's latest, relocated with only its historical runtime version pinned.
const frozen88Hashes = {
    "agents.ts": "9688f9669b1854e0e96d68bbb19f7e9789d8c8efb89169b5ed2525a0c7c9801b",
    "index.ts": "4be569354b8b66e0172f23f7ec3e13792308b9e0b37a16c5d4fb8b6a0636dd68",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "cb79f6123f3955ff4deda03304b30b8cb4ab38db25c08583b5be807569963b42",
    "proxy-contract.ts": "ba30ecb4405e568da4de5ee171ae8e84d0f4ff9384386547934025ff0d82f851",
    "queue.ts": "17c5d7a79cb316514b4392905eb69995646f74a796c803bbaf466dcd92df8253",
    "runtime.ts": "66835ec873ae9e9c0fc021d9c4de8b06feb6c28e073973ee57df5e6537cdcab0",
    "state.ts": "a756749b169d3de303e217306c9c56eddfd7c04d3a6f8c8c83051099ec8b3c19",
    "turn.ts": "8f4efb227dcae084a2fc97927235492094af15199210a9f12166b6645fc0a32a",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

for (const [name, hash] of Object.entries(frozen88Hashes)) {
    test(`released 1.0.88 ${name} is pinned and never imports a live generator`, () => {
        const text = readFileSync(new URL(`orchestration_1_0_88/${name}`, SRC), "utf8").replace(/\r\n/g, "\n");
        assert.equal(createHash("sha256").update(text).digest("hex"), hash);
        assert.doesNotMatch(text, /from ["']\.\.\/orchestration\//);
    });
}

test("signal routing opens only on 1.0.89; historical contracts remain composition v1", () => {
    assert.equal(readFileSync(new URL("orchestration_1_0_86/proxy-contract.ts", SRC), "utf8").trim(),
        'export const LIVE_SESSION_PROXY_CONTRACT = "tool-composition-v1";');
    for (const version of ["1.0.87", "1.0.88"]) {
        assert.equal(readFileSync(new URL(`orchestration_${version.replaceAll(".", "_")}/proxy-contract.ts`, SRC), "utf8").trim(),
            'export const LIVE_SESSION_PROXY_CONTRACT = "tool-composition-v1";');
    }
    assert.equal(readFileSync(new URL("orchestration/proxy-contract.ts", SRC), "utf8").trim(),
        'export const LIVE_SESSION_PROXY_CONTRACT = "signals-v1";');
});
