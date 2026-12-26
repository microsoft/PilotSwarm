// Managed-mode live harness (migration 0016). These suites call HorizonDB AI
// model management, ai.embed through a model-registry alias, and run only
// through `npm run test:managed-live`. They never skip: the preflight fails
// the run when the database or the alias cannot embed.
//
// Env (packages/horizon-store/.env):
//   HORIZON_DATABASE_URL     a HorizonDB with pg_durable and AI model management
//   HORIZON_EMBED_PROVIDER   must be "managed"
//   HORIZON_EMBED_ALIAS      model-registry alias (default "default-embedding")
//   HORIZON_EMBED_MODEL/_DIM label and dimension; text-embedding-3-small/1536
//                            for the default alias, required for any other

import { DB_URL, rawPool } from "../integration/_db.mjs";

const DEFAULT_ALIAS = "default-embedding";

function env(name) {
    const value = process.env[name]?.trim();
    return value && value !== "__PS_UNSET__" ? value : undefined;
}

export const ALIAS = env("HORIZON_EMBED_ALIAS") ?? DEFAULT_ALIAS;
export const MODEL = env("HORIZON_EMBED_MODEL") ?? (ALIAS === DEFAULT_ALIAS ? "text-embedding-3-small" : undefined);
export const DIM = Number(env("HORIZON_EMBED_DIM") ?? (ALIAS === DEFAULT_ALIAS ? "1536" : Number.NaN));
export const BAD_ALIAS = "pilotswarm-managed-live-no-such-alias";

/**
 * The dimensions argument for ai.embed, as embed_managed_dimensions (0016)
 * computes it: NULL keeps the native 1536 of text-embedding-3-small and
 * text-embedding-ada-002; any other model gets DIM.
 */
const NATIVE_1536 = new Set(["text-embedding-3-small", "text-embedding-ada-002"]);
export const DIM_ARG = DIM === 1536 && NATIVE_1536.has(MODEL?.toLowerCase()) ? null : DIM;

export function managedEmbedding(overrides = {}) {
    return { provider: "managed", alias: ALIAS, model: MODEL, dim: DIM, ...overrides };
}

// Under the 8000-character guard but far over the model's 8192-token input
// limit: Egyptian hieroglyphs are four UTF-8 bytes each and take several
// tokens apiece.
export const DENSE_TEXT = Array.from(
    { length: 7800 },
    (_, i) => String.fromCodePoint(0x13000 + ((i * 37) % 0x42f)),
).join("");

// N'Ko letters: two UTF-8 bytes and about two tokens each. The tick estimates
// two bytes per token, so this stays under the 8192-token limit by its
// estimate (about 7900) while the model counts about 15800 and rejects it.
export const UNDERCOUNTED_TEXT = Array.from(
    { length: 7900 },
    (_, i) => String.fromCodePoint(0x07ca + ((i * 7) % 33)),
).join("");

export async function preflight() {
    const problems = [];
    if (!DB_URL) problems.push("HORIZON_DATABASE_URL is not set");
    if (env("HORIZON_EMBED_PROVIDER")?.toLowerCase() !== "managed") problems.push("HORIZON_EMBED_PROVIDER must be managed");
    if (!MODEL || !Number.isInteger(DIM) || DIM < 1) {
        problems.push(`HORIZON_EMBED_MODEL and HORIZON_EMBED_DIM are required for alias ${ALIAS}`);
    }
    if (problems.length) {
        throw new Error(`managed-live preflight: ${problems.join("; ")} (see packages/horizon-store/.env.example)`);
    }

    const pool = rawPool();
    try {
        const { rows: [fn] } = await pool.query(
            `SELECT EXISTS (
                 SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'ai' AND p.proname = 'embed'
                    AND p.pronargs >= 1 AND p.proargtypes[0] = 'text[]'::regtype::oid) AS ok`);
        if (!fn.ok) {
            throw new Error("managed-live preflight: ai.embed(text[]) is not installed; enable AI model management on the cluster");
        }
        const { rows: [reg] } = await pool.query(
            `SELECT to_regprocedure('model_registry.model_list_all()') IS NOT NULL AS ok`);
        if (reg.ok) {
            const { rows } = await pool.query(`SELECT to_jsonb(m)::text AS entry FROM model_registry.model_list_all() m`);
            if (!rows.some((r) => r.entry.includes(JSON.stringify(ALIAS)))) {
                throw new Error(`managed-live preflight: alias ${ALIAS} is not in model_registry.model_list_all()`);
            }
        }
        let dim;
        try {
            const { rows } = await pool.query(
                `SELECT array_length(e.embedding, 1) AS dim
                   FROM ai.embed(ARRAY['pilotswarm managed-live preflight']::text[],
                                 model => $1, dimensions => $2::int, retry_attempts => 1) AS e(embedding)`,
                [ALIAS, DIM_ARG]);
            dim = rows[0]?.dim;
        } catch (err) {
            throw new Error(`managed-live preflight: ai.embed with alias ${ALIAS} failed: ${err.code} ${err.message}`);
        }
        if (dim !== DIM) {
            throw new Error(`managed-live preflight: alias ${ALIAS} returned ${dim} dimensions, expected ${DIM}`);
        }
    } finally {
        await pool.end();
    }
}
