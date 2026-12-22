/**
 * The published identity eligibility snapshot on PostgreSQL (migration 0116, table identity_eligibility).
 *
 * @module
 */

import type { RunAsMeEligibilitySnapshot } from "./identity-eligibility.js";

export interface RunAsMeEligibilityStore {
    /** Replace the published snapshot (last writer wins). */
    write(snapshot: RunAsMeEligibilitySnapshot): Promise<void>;
    /** The published snapshot, or null when none was written or the table does not exist (identity sessions off). */
    read(): Promise<unknown | null>;
}

export function createPgRunAsMeEligibilityStore(opts: { pool: any; schema: string }): RunAsMeEligibilityStore {
    const table = `"${opts.schema.replace(/"/g, '""')}".identity_eligibility`;
    return {
        async write(snapshot) {
            await opts.pool.query(
                `INSERT INTO ${table} (id, snapshot, written_at) VALUES (1, $1::jsonb, now())
                 ON CONFLICT (id) DO UPDATE SET snapshot = EXCLUDED.snapshot, written_at = EXCLUDED.written_at`,
                [JSON.stringify(snapshot)],
            );
        },
        async read() {
            try {
                const { rows } = await opts.pool.query(`SELECT snapshot FROM ${table} WHERE id = 1`);
                return rows[0]?.snapshot ?? null;
            } catch (error: any) {
                if (error?.code === "42P01") return null;
                throw error;
            }
        },
    };
}
