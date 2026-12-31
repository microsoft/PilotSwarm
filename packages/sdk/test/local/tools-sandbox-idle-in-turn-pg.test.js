/**
 * The idle stop leaves a sandbox alone while a turn of one of its sessions runs, also when the model thinks for longer than the
 * idle time between two commands. A turn whose Worker died for good keeps its mark, so this holds for one hour after the last command ended.
 */
import "../helpers/tools-sandbox-on.js";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "aad", subject: "user-idle-turn", displayName: "Idle Turn User" };
const PROFILE = { profileId: "five-minutes", idleTimeoutSeconds: 300 };
const LAST_ACTIVITY = new Date("2026-12-17T10:00:00.000Z");
const minutesLater = (minutes) => new Date(LAST_ACTIVITY.getTime() + minutes * 60_000);

describe("the idle stop and a running turn", () => {
    /** A running sandbox with the last activity at LAST_ACTIVITY and one session in it. */
    async function runningSandbox(catalog, schema) {
        const tag = crypto.randomUUID().slice(0, 8);
        const providerId = `prov-${tag}`;
        const reserved = await catalog.reserveSharedToolsSandbox({
            requestKey: `key-${tag}`, owner: OWNER, name: `sb-${tag}`, inputHash: `ih-${tag}`,
            providerId, profileId: PROFILE.profileId, profileRevision: "r1",
        });
        const { sandboxId } = await catalog.completeSharedToolsSandboxRetention({
            sandboxId: reserved.sandbox.sandboxId, workspaceRef: `ws:${tag}`, workspaceRevision: "wrev-1",
        });
        const sessionId = crypto.randomUUID();
        await catalog.createSession(sessionId, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId } });
        await catalog.pool.query(
            `UPDATE "${schema}".tools_sandboxes SET compute_state = 'running', allocation_id = $2, last_activity_at = $3, updated_at = $3 WHERE sandbox_id = $1`,
            [sandboxId, `alloc-${tag}`, LAST_ACTIVITY],
        );
        return {
            turn: (index) => catalog.pool.query(`UPDATE "${schema}".sessions SET active_turn_index = $2 WHERE session_id = $1`, [sessionId, index]),
            /** A command that began at LAST_ACTIVITY. Only its own row says when it ended, as after a read. */
            commandEnded: (executionClass, endedAt) => catalog.pool.query(
                `INSERT INTO "${schema}".managed_tool_calls
                    (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id, tool_name, execution_class,
                     arguments_canonical, input_hash, pinned_context, pinned_context_digest, original_allocation_id,
                     original_start_id, original_lease_epoch, status, job_tree_state, created_at, updated_at)
                 SELECT sandbox_id, lifetime_id, 'agent', 'call-1', session_id, 't3', 's1', 'bash', $2,
                        '{}', $3, '{}'::jsonb, $3, $4, 'start-1', 1, 'completed', 'exited', $5, $6
                   FROM "${schema}".session_sandbox_bindings WHERE session_id = $1`,
                [sessionId, executionClass, `sha256:${"0".repeat(64)}`, `alloc-${tag}`, LAST_ACTIVITY, endedAt],
            ),
            stopsAt: async (now) => {
                const { stoppedSandboxIds } = await catalog.sweepStoppableToolsSandboxes({
                    providerIds: [providerId], profileIdleTimeouts: [{ providerId, ...PROFILE }], limit: 16, now,
                });
                return stoppedSandboxIds.includes(sandboxId);
            },
        };
    }

    it("a model that thinks for 30 minutes finds its sandbox awake, and after the turn the idle stop comes", { timeout: 60_000 }, async () => {
        const catalog = await createCatalog(getEnv());
        try {
            const sandbox = await runningSandbox(catalog, getEnv().cmsSchema);
            await sandbox.turn(3);
            expect(await sandbox.stopsAt(minutesLater(30))).toBe(false);
            await sandbox.turn(null);
            expect(await sandbox.stopsAt(minutesLater(30))).toBe(true);
        } finally {
            await catalog.close();
        }
    });

    it("a turn that nobody ends keeps the sandbox awake for one hour after the last command, and no longer", { timeout: 60_000 }, async () => {
        const catalog = await createCatalog(getEnv());
        try {
            const sandbox = await runningSandbox(catalog, getEnv().cmsSchema);
            await sandbox.turn(3);
            expect(await sandbox.stopsAt(minutesLater(59))).toBe(false);
            expect(await sandbox.stopsAt(minutesLater(61))).toBe(true);
        } finally {
            await catalog.close();
        }
    });

    it.each([
        ["a read of 10 minutes", "read", 10],
        ["a build of 70 minutes", "write", 70],
    ])("the hour of a turn begins when the last command ends: %s", { timeout: 60_000 }, async (_name, executionClass, minutes) => {
        const catalog = await createCatalog(getEnv());
        try {
            const sandbox = await runningSandbox(catalog, getEnv().cmsSchema);
            await sandbox.turn(3);
            await sandbox.commandEnded(executionClass, minutesLater(minutes));
            expect(await sandbox.stopsAt(minutesLater(minutes + 6)), "after the idle time").toBe(false);
            expect(await sandbox.stopsAt(minutesLater(minutes + 59))).toBe(false);
            expect(await sandbox.stopsAt(minutesLater(minutes + 61))).toBe(true);
        } finally {
            await catalog.close();
        }
    });
});
