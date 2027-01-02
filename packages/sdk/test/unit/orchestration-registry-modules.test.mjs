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

test("each registered version is its own module's handler, exactly; the latest (1.0.91) is the live tree", async () => {
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.91");
    assert.equal(DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION, "1.0.82");
    const versions = DURABLE_SESSION_ORCHESTRATION_REGISTRY.map(entry => entry.version);
    assert.deepEqual(versions, ["1.0.82", "1.0.83", "1.0.84", "1.0.85", "1.0.86", "1.0.87", "1.0.88", "1.0.89", "1.0.90", "1.0.91"]);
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
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1).handler, live.durableSessionOrchestration_1_0_91);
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

test("the rollback list of the sandbox guide names every session version since the first release with sandboxes", () => {
    const guide = readFileSync(new URL("../../../../docs/sandboxes/operator-guide.md", import.meta.url), "utf8");
    const listed = guide.match(/i\.orchestration_version IN \(([^)]*)\)/)[1];
    const versions = DURABLE_SESSION_ORCHESTRATION_REGISTRY.map((entry) => entry.version);
    for (const version of versions.slice(versions.indexOf("1.0.90"))) {
        assert.ok(listed.includes(`'${version}'`), version);
        // A rollback to the first release with sandboxes has its own condition.
        if (version !== "1.0.90") assert.ok(guide.includes(`\`i.orchestration_version = '${version}'\``), version);
    }
});
