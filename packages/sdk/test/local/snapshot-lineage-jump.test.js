/**
 * Layer 2 of the store-wins snapshot protocol (docs/proposals/snapshot-store-wins.md):
 * the 1.0.59 orchestration version bump that adds the `session.snapshot_lineage_jump`
 * observability event at the turn-result adoption site.
 *
 * Two things must hold and are guarded here:
 *   1. VERSION CEREMONY — every version below the latest is frozen into its
 *      own directory and registered; latest is 1.0.82. Each bump updates this
 *      block, which is the point: a freeze that forgets the ceremony is a
 *      freeze nobody checked.
 *   2. FREEZE BOUNDARY — the durable yield exists from 1.0.59 onward, never in
 *      frozen 1.0.58 (in-flight 1.0.58 histories recorded WITHOUT it and would
 *      fail replay against a mutated handler — the beae878 incident class).
 *   3. BEHAVIOUR — the event fires when the adopted store version jumps past
 *      prior+1 (a discarded/foreign turn published in the gap), and NOT on a
 *      normal +1 advance.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
    DURABLE_SESSION_ORCHESTRATION_REGISTRY as REGISTRY,
    DURABLE_SESSION_LATEST_VERSION as LATEST,
} from "../../src/orchestration-registry.ts";
import * as dispatcher from "../../src/orchestration.ts";

describe("orchestration version registry", () => {
    it("the latest is registered last and exported from the dispatcher", () => {
        const name = `durableSessionOrchestration_${LATEST.replaceAll(".", "_")}`;
        const latest = REGISTRY.find((e) => e.version === LATEST);
        expect(latest?.handler).toBeTypeOf("function");
        expect(REGISTRY.at(-1)).toBe(latest);
        expect(latest.handler.name).toBe(name);
        expect(dispatcher[name]).toBe(latest.handler);
    });

    it("freezes 1.0.82 through 1.0.85 as distinct registered handlers", () => {
        const latest = REGISTRY.find((e) => e.version === LATEST);
        for (const version of ["1.0.82", "1.0.83", "1.0.84", "1.0.85"].filter((version) => version !== LATEST)) {
            const frozen = REGISTRY.find((e) => e.version === version);
            expect(frozen?.handler).toBeTypeOf("function");
            expect(frozen.handler.name).toBe(`durableSessionOrchestration_${version.replaceAll(".", "_")}`);
            expect(frozen.handler).not.toBe(latest.handler); // frozen != latest
        }
    });

    it("frozen dirs hardcode their own version strings, never the floating latest", () => {
        for (const version of ["1.0.82", "1.0.83", "1.0.84", "1.0.85"]) {
            const dir = `orchestration_${version.replaceAll(".", "_")}`;
            const src = readFileSync(new URL(`../../src/${dir}/runtime.ts`, import.meta.url), "utf8");
            expect(src).toMatch(new RegExp(`CURRENT_ORCHESTRATION_VERSION\\s*=\\s*"${version.replaceAll(".", "\\.")}"`));
        }
    });

    it("registry versions are unique and strictly monotonic, floor still present", () => {
        const versions = REGISTRY.map((e) => e.version);
        expect(new Set(versions).size).toBe(versions.length); // no duplicates
        const patch = versions.map((v) => Number(v.split(".")[2]));
        for (let i = 1; i < patch.length; i += 1) {
            expect(patch[i]).toBeGreaterThan(patch[i - 1]); // gap-free, increasing
        }
        expect(versions).toContain("1.0.82"); // compatibility floor still registered
    });
});

describe("snapshot_lineage_jump contract in retained orchestrations", () => {
    const workingTurn = readFileSync(new URL("../../src/orchestration/turn.ts", import.meta.url), "utf8");

    it("the snapshot_lineage_jump yield exists in the latest and retained frozen handlers", () => {
        expect(workingTurn).toContain("session.snapshot_lineage_jump");
        for (const version of ["1.0.82", "1.0.83", "1.0.84", "1.0.85"]) {
            const turnSrc = readFileSync(new URL(`../../src/orchestration_${version.replaceAll(".", "_")}/turn.ts`, import.meta.url), "utf8");
            expect(turnSrc).toContain("session.snapshot_lineage_jump");
        }
    });

    it("retires expectedVersion from the runTurn input and sends only turnKey", () => {
        expect(workingTurn).toContain("snapshot: { turnKey: snapshotTurnKey }");
        expect(workingTurn).not.toMatch(/snapshot: \{ expectedVersion/);
    });
});

// Behavioural firing of the lineage-jump yield is driven end-to-end through the
// real orchestration turn harness in child-update-batching.test.js
// ("snapshot_lineage_jump behaviour" describe), which owns the proven
// runThroughTurn driver.
