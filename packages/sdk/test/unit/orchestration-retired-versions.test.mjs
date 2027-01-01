/**
 * Unit tests for retired orchestration versions (1.0.26..1.0.81), version
 * classification, typed error payload, worker sentinels, and client
 * _startSessionsAt enforcement.
 *
 * Run: node --test test/unit/orchestration-retired-versions.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
    DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION,
    DURABLE_SESSION_LATEST_VERSION,
    DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
    DURABLE_SESSION_LEGACY_ARCHIVE_URL,
    DURABLE_SESSION_LEGACY_BUILD_DOC,
    DURABLE_SESSION_ORCHESTRATION_REGISTRY,
    DURABLE_SESSION_RETIRED_MAX_VERSION,
    DURABLE_SESSION_RETIRED_MIN_VERSION,
    DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS,
    ORCHESTRATION_VERSION_RETIRED_CODE,
    PilotSwarmClient,
    extractSessionOrchestrationVersion,
    isRetiredSessionOrchestrationVersion,
    retiredSessionOrchestrationError,
} from "../../dist/index.js";

test("isRetiredSessionOrchestrationVersion classifies retired, active, future, and invalid versions", () => {
    for (const version of ["1.0.0", "1.0.26", "1.0.46", "1.0.47", "1.0.56", "1.0.64", "1.0.71", "1.0.81"]) {
        assert.equal(isRetiredSessionOrchestrationVersion(version), true, `expected ${version} to be retired`);
    }
    for (const version of ["1.0.82", "1.0.83", "1.0.84", "1.0.85", "1.0.86", "1.0.87", "1.0.88", "1.0.89", "1.0.90", "1.0.91"]) {
        assert.equal(isRetiredSessionOrchestrationVersion(version), false, `expected ${version} not to be retired`);
    }
    for (const version of [null, undefined, "", "2.0.0", "1.0.-1", "1.0.081", "1.0.81-beta", "invalid"]) {
        assert.equal(isRetiredSessionOrchestrationVersion(version), false, `expected ${String(version)} not to be retired`);
    }

    assert.equal(
        extractSessionOrchestrationVersion({ orchestrationName: "durable-session-v2", orchestrationVersion: "1.0.81" }),
        "1.0.81",
    );
    assert.equal(
        extractSessionOrchestrationVersion({ orchestrationVersion: "1.0.81" }),
        "1.0.81",
    );
    assert.equal(
        extractSessionOrchestrationVersion({ orchestrationName: "end-mark-listener", orchestrationVersion: "1.0.0" }),
        null,
        "non-session orchestrations registered at 1.0.0 must not be treated as retired durable-session-v2 instances",
    );
    assert.equal(extractSessionOrchestrationVersion(null), null);
});

test("retiredSessionOrchestrationError carries exact structured metadata and actionable guidance", () => {
    const err = retiredSessionOrchestrationError("1.0.64", {
        sessionId: "abcdef12-3456-4789-9abc-def012345678",
        operation: "send",
    });

    assert.ok(err instanceof Error);
    assert.equal(err.code, ORCHESTRATION_VERSION_RETIRED_CODE);
    assert.equal(err.code, "ORCHESTRATION_VERSION_RETIRED");
    assert.equal(err.statusCode, 409);
    assert.equal(err.status, 409);
    assert.equal(err.version, "1.0.64");
    assert.equal(err.retiredRange, "1.0.26..1.0.81");
    assert.equal(err.supportedRange, "1.0.82..1.0.91");
    assert.equal(err.archiveBranch, DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH);
    assert.equal(err.archiveUrl, DURABLE_SESSION_LEGACY_ARCHIVE_URL);
    assert.equal(err.buildGuide, DURABLE_SESSION_LEGACY_BUILD_DOC);
    assert.equal(err.exposeDetails, true);
    assert.deepEqual(err.details, {
        version: "1.0.64",
        retiredRange: "1.0.26..1.0.81",
        supportedRange: "1.0.82..1.0.91",
        archiveBranch: "waldemort/archive-tui-and-legacy-orchestrations",
        archiveUrl: "https://github.com/microsoft/PilotSwarm/tree/waldemort/archive-tui-and-legacy-orchestrations",
        buildGuide: "docs/developer/legacy-orchestration-build.md",
        sessionId: "abcdef12-3456-4789-9abc-def012345678",
        operation: "send",
    });

    assert.match(err.message, /Cannot send:/);
    assert.match(err.message, /Session abcdef12 uses retired orchestration version 1\.0\.64/);
    assert.match(err.message, /1\.0\.26\.\.1\.0\.81/);
    assert.match(err.message, /1\.0\.82\.\.1\.0\.91/);
    assert.match(err.message, /waldemort\/archive-tui-and-legacy-orchestrations/);
    assert.match(err.message, /https:\/\/github\.com\/microsoft\/PilotSwarm\/tree\/waldemort\/archive-tui-and-legacy-orchestrations/);
    assert.match(err.message, /docs\/developer\/legacy-orchestration-build\.md/);
});

test("active registry and retired sentinels partition 1.0.26..1.0.91 cleanly", () => {
    assert.equal(DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION, "1.0.82");
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.91");
    assert.equal(DURABLE_SESSION_RETIRED_MIN_VERSION, "1.0.26");
    assert.equal(DURABLE_SESSION_RETIRED_MAX_VERSION, "1.0.81");

    const active = DURABLE_SESSION_ORCHESTRATION_REGISTRY.map((entry) => entry.version);
    assert.deepEqual(active, ["1.0.82", "1.0.83", "1.0.84", "1.0.85", "1.0.86", "1.0.87", "1.0.88", "1.0.89", "1.0.90", "1.0.91"]);

    const sentinels = DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS.map((entry) => entry.version);
    assert.equal(sentinels.length, 56);
    assert.equal(sentinels[0], "1.0.26");
    assert.equal(sentinels.at(-1), "1.0.81");

    for (const version of ["1.0.26", "1.0.47", "1.0.64", "1.0.81"]) {
        const entry = DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS.find((s) => s.version === version);
        assert.ok(entry, `sentinel missing for ${version}`);
        const traces = [];
        const gen = entry.handler({ traceInfo: (line) => traces.push(line) }, { sessionId: "sess-retired-1" });
        assert.throws(
            () => gen.next(),
            (err) => err?.code === "ORCHESTRATION_VERSION_RETIRED"
                && err?.statusCode === 409
                && err?.version === version
                && err?.archiveBranch === DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH
                && err?.buildGuide === DURABLE_SESSION_LEGACY_BUILD_DOC,
        );
        assert.ok(traces.some((line) => line.includes("ORCHESTRATION_VERSION_RETIRED") && line.includes(version)));
    }
});

test("PilotSwarmClient._startSessionsAt throws ORCHESTRATION_VERSION_RETIRED for retired versions", () => {
    const client = new PilotSwarmClient({ store: "postgres://unused.invalid/pilotswarm" });

    for (const version of ["1.0.26", "1.0.47", "1.0.64", "1.0.81"]) {
        assert.throws(
            () => client._startSessionsAt(version),
            (err) => err?.code === "ORCHESTRATION_VERSION_RETIRED"
                && err?.statusCode === 409
                && err?.version === version
                && err?.archiveBranch === "waldemort/archive-tui-and-legacy-orchestrations"
                && err?.buildGuide === "docs/developer/legacy-orchestration-build.md",
            `expected retired error for ${version}`,
        );
    }

    for (const version of ["1.0.82", "1.0.83", "1.0.84", "1.0.85", "1.0.86", "1.0.87", "1.0.88", "1.0.89", "1.0.90", "1.0.91"]) {
        client._startSessionsAt(version);
    }

    assert.throws(() => client._startSessionsAt("1.0.99"), /New sessions start at a registered version/);
});

test("enable-legacy-orchestrations.mjs rejects leading-dash --ref (M5) and unsupported --max gaps (I7)", () => {
    const scriptPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../../scripts/enable-legacy-orchestrations.mjs",
    );
    assert.throws(
        () => execFileSync(process.execPath, [scriptPath, "--ref", "--all", "--dry-run"], { encoding: "utf8", stdio: "pipe" }),
        /must not start with '-'/,
    );
    assert.throws(
        () => execFileSync(process.execPath, [scriptPath, "--min", "1.0.47", "--max", "1.0.60", "--dry-run"], { encoding: "utf8", stdio: "pipe" }),
        /Unknown or incomplete argument: --max/,
    );
});
