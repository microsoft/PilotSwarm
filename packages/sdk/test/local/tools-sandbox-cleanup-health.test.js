import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import {
    PgSessionCatalog,
    WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY,
    sanitizeToolsSandboxCleanupErrorCode,
    isSystemWorkflowHeldForLifetime,
    lockSystemWorkflowControl,
    raiseSystemWorkflowFloorInTx,
    writeSystemWorkflowHoldInTx,
} from "../../src/cms.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const SYSTEM_REF = "pilotswarm/tools-sandbox-cleanup";

function qId(schema) {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

function pgPoolConfig(connectionString) {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get("sslmode") ?? "").toLowerCase();
    const relaxSsl = sslMode === "require" || sslMode === "prefer";
    if (relaxSsl) parsed.searchParams.delete("sslmode");
    return {
        connectionString: parsed.toString(),
        max: 6,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

async function createIsolatedCatalog(prefix) {
    const schema = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    await ensureTestCatalogSchema(schema, { store: getEnv().store });
    const catalog = await PgSessionCatalog.create(getEnv().store, schema);
    await catalog.initialize();
    const pool = new pg.Pool(pgPoolConfig(getEnv().store));
    return {
        schema,
        catalog,
        pool,
        async cleanup() {
            await catalog.close().catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.end().catch(() => {});
        },
    };
}

describe("T03: system_workflow_control API, cleanup health read, and worker registry provider check", () => {
    it("reads, creates, locks FOR UPDATE (serializing concurrent transactions), raises floor monotonically, writes hold with lifetime, and records last pass + counters", { timeout: TIMEOUT }, async () => {
        const ctx = await createIsolatedCatalog("tsbx_ctl");
        try {
            const { catalog, pool, schema } = ctx;

            // Absent control row reads null and lock without seed returns null.
            expect(await catalog.readSystemWorkflowControl(SYSTEM_REF)).toBeNull();
            const lockedMissing = await catalog.withSystemWorkflowControlLock(
                SYSTEM_REF,
                undefined,
                async (_client, row) => row,
            );
            expect(lockedMissing).toBeNull();

            // Create is idempotent and preserves initial floor.
            const firstCreate = await catalog.createSystemWorkflowControl({
                ref: SYSTEM_REF,
                minVersion: "1.2.0",
                minVersionSha256: "sha-120",
            });
            expect(firstCreate.created).toBe(true);
            expect(firstCreate.row).toMatchObject({
                ref: SYSTEM_REF,
                minVersion: "1.2.0",
                minVersionSha256: "sha-120",
                hold: null,
                lastPass: null,
                passCount: 0,
                providerlessPassCount: 0,
            });

            const dupCreate = await catalog.createSystemWorkflowControl({
                ref: SYSTEM_REF,
                minVersion: "9.9.9",
                minVersionSha256: "sha-999",
            });
            expect(dupCreate.created).toBe(false);
            expect(dupCreate.row.minVersion).toBe("1.2.0");
            expect(dupCreate.row.minVersionSha256).toBe("sha-120");

            // Floor only rises (semver order: 1.10.0 > 1.2.0 > 1.1.0), and same version with different digest is refused.
            const lowerAttempt = await catalog.raiseSystemWorkflowFloor({
                ref: SYSTEM_REF,
                version: "1.1.0",
                sha256: "sha-110",
            });
            expect(lowerAttempt.outcome).toBe("below_floor");
            expect(lowerAttempt.raised).toBe(false);
            expect(lowerAttempt.row.minVersion).toBe("1.2.0");
            expect(lowerAttempt.row.minVersionSha256).toBe("sha-120");

            const sameMatch = await catalog.raiseSystemWorkflowFloor({
                ref: SYSTEM_REF,
                version: "1.2.0",
                sha256: "sha-120",
            });
            expect(sameMatch.outcome).toBe("unchanged");
            expect(sameMatch.raised).toBe(false);

            const digestMismatch = await catalog.raiseSystemWorkflowFloor({
                ref: SYSTEM_REF,
                version: "1.2.0",
                sha256: "sha-tampered",
            });
            expect(digestMismatch.outcome).toBe("digest_mismatch");
            expect(digestMismatch.raised).toBe(false);
            expect(digestMismatch.row.minVersionSha256).toBe("sha-120");

            const raised = await catalog.raiseSystemWorkflowFloor({
                ref: SYSTEM_REF,
                version: "1.10.0",
                sha256: "sha-1100",
            });
            expect(raised.outcome).toBe("raised");
            expect(raised.raised).toBe(true);
            expect(raised.previousVersion).toBe("1.2.0");
            expect(raised.row.minVersion).toBe("1.10.0");
            expect(raised.row.minVersionSha256).toBe("sha-1100");

            const downgradeAfterRaise = await catalog.raiseSystemWorkflowFloor({
                ref: SYSTEM_REF,
                version: "1.2.0",
                sha256: "sha-120",
            });
            expect(downgradeAfterRaise.outcome).toBe("below_floor");
            expect(downgradeAfterRaise.raised).toBe(false);
            expect(downgradeAfterRaise.row.minVersion).toBe("1.10.0");

            // FOR UPDATE lock helper serializes a second transaction until commit (natural control-row-first lock order).
            const clientA = await pool.connect();
            const clientB = await pool.connect();
            const events = [];
            try {
                await clientA.query("BEGIN ISOLATION LEVEL READ COMMITTED");
                const lockedA = await lockSystemWorkflowControl(clientA, schema, SYSTEM_REF);
                expect(lockedA?.minVersion).toBe("1.10.0");
                events.push("A-locked");

                const txB = (async () => {
                    await clientB.query("BEGIN ISOLATION LEVEL READ COMMITTED");
                    events.push("B-waiting");
                    const resB = await raiseSystemWorkflowFloorInTx(clientB, schema, {
                        ref: SYSTEM_REF,
                        version: "1.11.0",
                        sha256: "sha-1110",
                    });
                    events.push(`B-got:${resB.outcome}:${resB.row.minVersion}`);
                    await clientB.query("COMMIT");
                    return resB;
                })();

                // Give txB a moment to block on the FOR UPDATE lock while A still holds it.
                await new Promise((r) => setTimeout(r, 150));
                expect(events).toEqual(["A-locked", "B-waiting"]);

                // A raises floor to 2.0.0 and commits; B must then observe 2.0.0 and NOT downgrade to 1.11.0.
                const resA = await raiseSystemWorkflowFloorInTx(clientA, schema, {
                    ref: SYSTEM_REF,
                    version: "2.0.0",
                    sha256: "sha-200",
                });
                expect(resA.outcome).toBe("raised");
                events.push("A-committing");
                await clientA.query("COMMIT");

                const resB = await txB;
                expect(resB.outcome).toBe("below_floor");
                expect(resB.raised).toBe(false);
                expect(resB.row.minVersion).toBe("2.0.0");
                expect(events).toEqual([
                    "A-locked",
                    "B-waiting",
                    "A-committing",
                    "B-got:below_floor:2.0.0",
                ]);
            } finally {
                await clientA.query("ROLLBACK").catch(() => {});
                await clientB.query("ROLLBACK").catch(() => {});
                clientA.release();
                clientB.release();
            }

            // Concurrent cold-start lock with seed on a brand-new ref serializes cleanly without conflict errors.
            const coldRef = "pilotswarm/cold-start-test";
            const [coldA, coldB] = await Promise.all([
                catalog.withSystemWorkflowControlLock(
                    coldRef,
                    { minVersion: "1.0.0", minVersionSha256: "sha-cold-1" },
                    async (client, row) => {
                        expect(row?.ref).toBe(coldRef);
                        await new Promise((r) => setTimeout(r, 60));
                        return raiseSystemWorkflowFloorInTx(client, schema, {
                            ref: coldRef,
                            version: "1.5.0",
                            sha256: "sha-cold-15",
                        });
                    },
                ),
                catalog.withSystemWorkflowControlLock(
                    coldRef,
                    { minVersion: "1.0.0", minVersionSha256: "sha-cold-1" },
                    async (client, row) => {
                        expect(row?.ref).toBe(coldRef);
                        return raiseSystemWorkflowFloorInTx(client, schema, {
                            ref: coldRef,
                            version: "1.2.0",
                            sha256: "sha-cold-12",
                        });
                    },
                ),
            ]);
            const coldFinal = await catalog.readSystemWorkflowControl(coldRef);
            expect(coldFinal?.minVersion).toBe("1.5.0");
            expect(coldFinal?.minVersionSha256).toBe("sha-cold-15");
            expect(coldA.outcome).toBe("raised");
            expect(["raised", "below_floor"]).toContain(coldB.outcome);

            // Hold keeps its lifetime, supports stop -> cancel inside a caller transaction, and carries no actor name.
            const holdAt = new Date("2026-12-19T04:00:00.000Z");
            const heldStop = await catalog.writeSystemWorkflowHold({
                ref: SYSTEM_REF,
                kind: "stop",
                runId: "run-1",
                lifetimeId: "lt-mgr-1",
                at: holdAt,
            });
            expect(heldStop.hold).toEqual({
                kind: "stop",
                runId: "run-1",
                lifetimeId: "lt-mgr-1",
                at: holdAt,
            });
            expect(isSystemWorkflowHeldForLifetime(heldStop, "lt-mgr-1")).toBe(true);
            expect(isSystemWorkflowHeldForLifetime(heldStop, "lt-mgr-2")).toBe(false);

            const heldCancel = await catalog.withTransaction(async (client) => {
                return writeSystemWorkflowHoldInTx(client, schema, {
                    ref: SYSTEM_REF,
                    kind: "cancel",
                    runId: "run-1",
                    lifetimeId: "lt-mgr-1",
                    at: new Date("2026-12-19T04:05:00.000Z"),
                });
            });
            expect(heldCancel.hold?.kind).toBe("cancel");
            expect(heldCancel.hold?.lifetimeId).toBe("lt-mgr-1");
            expect(Object.keys(heldCancel.hold ?? {}).sort()).toEqual(["at", "kind", "lifetimeId", "runId"]);

            // Last pass summary sanitizes extra keys and bumps counters atomically.
            const pass1 = await catalog.writeSystemWorkflowLastPass({
                ref: SYSTEM_REF,
                summary: {
                    at: "2026-12-19T04:10:00.000Z",
                    observed: 2,
                    stopped: 1,
                    claimed: 3,
                    completed: 2,
                    failed: 1,
                    deferred: 0,
                    workerHasProvider: true,
                    openOver5m: 1,
                    oldestOpenSeconds: 420,
                    // Extra keys must be stripped before persistence.
                    sandboxId: "sbx-secret-must-strip",
                    actorName: "Alice Admin",
                },
            });
            expect(pass1.passCount).toBe(1);
            expect(pass1.providerlessPassCount).toBe(0);
            expect(pass1.lastPass).toEqual({
                at: "2026-12-19T04:10:00.000Z",
                observed: 2,
                stopped: 1,
                claimed: 3,
                completed: 2,
                failed: 1,
                waiting: 0,
                deferred: 0,
                workerHasProvider: true,
                openOver5m: 1,
                oldestOpenSeconds: 420,
            });
            expect(JSON.stringify(pass1.lastPass)).not.toContain("sbx-secret");
            expect(JSON.stringify(pass1.lastPass)).not.toContain("Alice");

            const pass2 = await catalog.writeSystemWorkflowLastPass({
                ref: SYSTEM_REF,
                summary: {
                    at: "2026-12-19T04:10:10.000Z",
                    observed: 0,
                    stopped: 0,
                    claimed: 0,
                    completed: 0,
                    failed: 0,
                    deferred: 0,
                    workerHasProvider: false,
                    openOver5m: 1,
                    oldestOpenSeconds: 430,
                },
            });
            expect(pass2.passCount).toBe(2);
            expect(pass2.providerlessPassCount).toBe(1);

            const bumped = await catalog.bumpSystemWorkflowPassCounters({
                ref: SYSTEM_REF,
                passDelta: 3,
                providerlessDelta: 2,
            });
            expect(bumped.passCount).toBe(5);
            expect(bumped.providerlessPassCount).toBe(3);

            // Reset counters for a new run keeps an active hold for the same lifetime,
            // and clears a stale hold only when the lifetime changed.
            const resetSameLt = await catalog.resetSystemWorkflowPassCounters({
                ref: SYSTEM_REF,
                clearStaleHoldForLifetimeId: "lt-mgr-1",
            });
            expect(resetSameLt.passCount).toBe(0);
            expect(resetSameLt.providerlessPassCount).toBe(0);
            expect(resetSameLt.hold?.lifetimeId).toBe("lt-mgr-1");

            const resetNewLt = await catalog.resetSystemWorkflowPassCounters({
                ref: SYSTEM_REF,
                clearStaleHoldForLifetimeId: "lt-mgr-2",
            });
            expect(resetNewLt.hold).toBeNull();
        } finally {
            await ctx.cleanup();
        }
    });

    it("readToolsSandboxCleanupHealth returns counts, oldest age, open over 5m, and top 5 sanitized error codes with no ids", { timeout: TIMEOUT }, async () => {
        const ctx = await createIsolatedCatalog("tsbx_hlth");
        try {
            const { catalog, pool, schema } = ctx;
            const s = qId(schema);
            const now = new Date("2026-12-19T05:00:00.000Z");

            // Empty queue returns zeroes and null oldestOpenSeconds.
            const empty = await catalog.readToolsSandboxCleanupHealth({ now });
            expect(empty).toEqual({
                pending: 0,
                inProgress: 0,
                failing: 0,
                oldestOpenSeconds: null,
                openOver5m: 0,
                topErrorCodes: [],
            });

            // Helper to seed cleanup rows directly with controlled ages, statuses, attempts and error codes.
            const seedRow = async ({
                scope = "resource",
                sandboxId,
                allocationId = `alloc-${randomUUID().slice(0, 8)}`,
                status = "pending",
                attempts = 0,
                ageSeconds = 10,
                errorCode = null,
                errorMessage = null,
            }) => {
                const createdAt = new Date(now.getTime() - ageSeconds * 1000);
                await pool.query(
                    `INSERT INTO ${s}.tools_sandbox_cleanup
                        (scope, sandbox_id, allocation_id, provider_id, release_payload, status, attempts,
                         last_error_code, last_error_message, created_at, updated_at, completed_at)
                     VALUES ($1, $2, $3, 'aks', '{}'::jsonb, $4, $5, $6, $7, $8, $8, $9)`,
                    [
                        scope,
                        sandboxId,
                        allocationId,
                        status,
                        attempts,
                        errorCode,
                        errorMessage,
                        createdAt,
                        status === "completed" ? now : null,
                    ],
                );
            };

            // Completed old rows (including one with an error code) must be excluded.
            await seedRow({
                sandboxId: "sbx-done-secret-1",
                status: "completed",
                attempts: 25,
                ageSeconds: 3600,
                errorCode: "RELEASE_TIMEOUT",
                errorMessage: "completed old error for sbx-done-secret-1",
            });

            // Open rows with various ages, attempts, and error codes (both known and unknown/sensitive).
            // 4 x PROVIDER_UNAVAILABLE
            for (let i = 0; i < 4; i++) {
                await seedRow({
                    sandboxId: `sbx-prov-${i}-secret`,
                    status: i === 0 ? "in_progress" : "pending",
                    attempts: i === 0 ? 12 : 2,
                    ageSeconds: i === 0 ? 610 : 60, // oldest open = 610s (> 5m)
                    errorCode: "PROVIDER_UNAVAILABLE",
                    errorMessage: `actor=alice@contoso.com sandbox=sbx-prov-${i}-secret`,
                });
            }
            // 3 x unknown/unsanitized codes -> MUST aggregate into ONE { code: "OTHER", count: 3 }.
            await seedRow({
                sandboxId: "sbx-raw-1",
                status: "pending",
                attempts: 10, // failing (>= 10)
                ageSeconds: 301, // > 300s -> openOver5m
                errorCode: "sbx-raw-1:custom-boom",
            });
            await seedRow({
                sandboxId: "sbx-raw-2",
                status: "pending",
                attempts: 1,
                ageSeconds: 300, // exactly 300s -> NOT strictly > 5m
                errorCode: "alice@example.com-timeout",
            });
            await seedRow({
                sandboxId: "sbx-raw-3",
                status: "in_progress",
                attempts: 15, // failing
                ageSeconds: 45,
                errorCode: "TOTALLY_UNKNOWN_CODE_99",
            });
            // 2 x RELEASE_TIMEOUT
            await seedRow({ sandboxId: "sbx-rt-1", status: "pending", attempts: 3, ageSeconds: 120, errorCode: "RELEASE_TIMEOUT" });
            await seedRow({ sandboxId: "sbx-rt-2", status: "pending", attempts: 4, ageSeconds: 90, errorCode: "RELEASE_TIMEOUT" });
            // 2 x WORKSPACE_UNAVAILABLE
            await seedRow({ sandboxId: "sbx-wu-1", status: "pending", attempts: 1, ageSeconds: 30, errorCode: "WORKSPACE_UNAVAILABLE" });
            await seedRow({ sandboxId: "sbx-wu-2", status: "pending", attempts: 1, ageSeconds: 20, errorCode: "WORKSPACE_UNAVAILABLE" });
            // 1 x ALLOCATION_LOST (5th place tie-break alphabetically before SANDBOX_BUSY)
            await seedRow({ sandboxId: "sbx-al-1", status: "pending", attempts: 1, ageSeconds: 15, errorCode: "ALLOCATION_LOST" });
            // 1 x SANDBOX_BUSY (6th place -> trimmed by top-5 cap)
            await seedRow({ sandboxId: "sbx-sb-1", status: "pending", attempts: 1, ageSeconds: 10, errorCode: "SANDBOX_BUSY" });
            // 1 open row with no error code
            await seedRow({ sandboxId: "sbx-ok-1", status: "pending", attempts: 0, ageSeconds: 5, errorCode: null });

            const health = await catalog.readToolsSandboxCleanupHealth({ now });
            expect(health).toEqual({
                pending: 12,
                inProgress: 2,
                failing: 3,
                oldestOpenSeconds: 610,
                openOver5m: 2,
                topErrorCodes: [
                    { code: "PROVIDER_UNAVAILABLE", count: 4 },
                    { code: "OTHER", count: 3 },
                    { code: "RELEASE_TIMEOUT", count: 2 },
                    { code: "WORKSPACE_UNAVAILABLE", count: 2 },
                    { code: "ALLOCATION_LOST", count: 1 },
                ],
            });

            // Sanitization check: zero sandbox ids, allocation ids, or actor names anywhere in the payload.
            const serialized = JSON.stringify(health);
            expect(serialized).not.toContain("sbx-");
            expect(serialized).not.toContain("alloc-");
            expect(serialized).not.toContain("alice");
            expect(serialized).not.toContain("TOTALLY_UNKNOWN");

            expect(sanitizeToolsSandboxCleanupErrorCode("RELEASE_TIMEOUT")).toBe("RELEASE_TIMEOUT");
            expect(sanitizeToolsSandboxCleanupErrorCode("sbx-123-secret")).toBe("OTHER");
            expect(sanitizeToolsSandboxCleanupErrorCode(null)).toBe("OTHER");
        } finally {
            await ctx.cleanup();
        }
    });

    it("readToolsSandboxWorkerFleetStatus reads live workers' sandbox provider sets from capabilities and detects mismatches without leaking ids", { timeout: TIMEOUT }, async () => {
        const ctx = await createIsolatedCatalog("tsbx_wreg");
        try {
            const { catalog, pool, schema } = ctx;
            const s = qId(schema);

            // Empty workers registry is uniform with 0 live workers.
            expect(await catalog.readToolsSandboxWorkerFleetStatus()).toEqual({
                liveWorkerCount: 0,
                workersWithProvidersCount: 0,
                providerlessWorkerCount: 0,
                distinctProviderSetCount: 0,
                fleetNonUniform: false,
            });

            // Uniform fleet: two live workers with same provider set in different order / with duplicate and 'null'.
            await catalog.workerHeartbeat({
                workerNodeId: "worker-alpha-secret-id",
                pool: "default",
                phase: "ready",
                owner: { provider: "aad", subject: "alice-owner-subject" },
                info: {
                    capabilities: {
                        blobStore: true,
                        [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: ["aks", "docker"],
                    },
                },
                state: { "system-agents": { heartbeatMs: 15_000 } },
            });
            await catalog.workerHeartbeat({
                workerNodeId: "worker-beta-secret-id",
                pool: "default",
                phase: "ready",
                owner: { provider: "aad", subject: "bob-owner-subject" },
                info: {
                    capabilities: {
                        blobStore: true,
                        [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: ["docker", "aks", "aks", "null"],
                    },
                },
                state: { "system-agents": { heartbeatMs: 15_000 } },
            });

            const uniform = await catalog.readToolsSandboxWorkerFleetStatus();
            expect(uniform).toEqual({
                liveWorkerCount: 2,
                workersWithProvidersCount: 2,
                providerlessWorkerCount: 0,
                distinctProviderSetCount: 1,
                fleetNonUniform: false,
            });

            // Stale worker with different providers (> 90s old) is ignored and keeps the fleet uniform.
            await catalog.workerHeartbeat({
                workerNodeId: "worker-stale-secret-id",
                pool: "default",
                phase: "ready",
                info: {
                    capabilities: {
                        [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: ["other-provider"],
                    },
                },
            });
            await pool.query(
                `UPDATE ${s}.workers SET updated_at = now() - interval '5 minutes' WHERE worker_node_id = $1`,
                ["worker-stale-secret-id"],
            );

            const stillUniform = await catalog.readToolsSandboxWorkerFleetStatus();
            expect(stillUniform).toEqual({
                liveWorkerCount: 2,
                workersWithProvidersCount: 2,
                providerlessWorkerCount: 0,
                distinctProviderSetCount: 1,
                fleetNonUniform: false,
            });

            // Live worker with extended heartbeatMs (60s -> 180s window) still counts as live at 120s age.
            await catalog.workerHeartbeat({
                workerNodeId: "worker-slow-hb-secret-id",
                pool: "default",
                phase: "ready",
                info: {
                    capabilities: {
                        [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: ["aks"],
                    },
                },
                state: { "system-agents": { heartbeatMs: 60_000 } },
            });
            await pool.query(
                `UPDATE ${s}.workers SET updated_at = now() - interval '120 seconds' WHERE worker_node_id = $1`,
                ["worker-slow-hb-secret-id"],
            );

            const mismatchProviders = await catalog.readToolsSandboxWorkerFleetStatus();
            expect(mismatchProviders).toEqual({
                liveWorkerCount: 3,
                workersWithProvidersCount: 3,
                providerlessWorkerCount: 0,
                distinctProviderSetCount: 2,
                fleetNonUniform: true,
            });

            // Add a live providerless worker (no toolsSandboxProviders capability) -> 3 distinct sets.
            await catalog.workerHeartbeat({
                workerNodeId: "worker-providerless-secret-id",
                pool: "default",
                phase: "ready",
                info: {
                    capabilities: { blobStore: true },
                },
            });

            const withProviderless = await catalog.readToolsSandboxWorkerFleetStatus();
            expect(withProviderless).toEqual({
                liveWorkerCount: 4,
                workersWithProvidersCount: 3,
                providerlessWorkerCount: 1,
                distinctProviderSetCount: 3,
                fleetNonUniform: true,
            });

            // Result carries counts and fleetNonUniform only: no worker ids, no provider ids, no owner names.
            const serialized = JSON.stringify(withProviderless);
            expect(serialized).not.toContain("worker-");
            expect(serialized).not.toContain("alice");
            expect(serialized).not.toContain("bob");
            expect(serialized).not.toContain("aks");
            expect(serialized).not.toContain("docker");
        } finally {
            await ctx.cleanup();
        }
    });
});
