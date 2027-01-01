/**
 * Shared parser for the durable embedder env vars (`HORIZON_EMBED_*` and
 * `PILOTSWARM_EMBED_*`). `horizon-env.ts` and `storage-config.ts` both call it
 * so the two entry points cannot drift.
 *
 *   <STEM>_PROVIDER   "http" (default) or "managed". Unset, blank or the deploy
 *                     sentinel `__PS_UNSET__` mean "http"; anything else throws.
 *
 * http (an OpenAI/Azure-compatible endpoint called from the database):
 *   <STEM>_URL/MODEL/DIM   all three required, else no embedder (lexical-only)
 *   <STEM>_API_KEY         optional key
 *   <STEM>_API_KEY_HEADER  key header (default "api-key")
 *   <STEM>_BEARER          send "Bearer <key>"; inferred for "Authorization"
 *
 * managed (keyless: the database embeds through a model-registry alias):
 *   <STEM>_ALIAS       alias (default "default-embedding")
 *   <STEM>_MODEL/DIM   model label and dimension; default to
 *                      text-embedding-3-small / 1536 for the default alias and
 *                      are required for any other alias
 *   <STEM>_TPM_BUDGET  tokens per minute the loops may spend (default 60000)
 *   URL and key vars are ignored.
 *
 * @module
 */

import type { EmbeddingEndpointConfig, HttpEmbeddingEndpointConfig } from "./facts-store.js";

export const DEFAULT_MANAGED_EMBED_ALIAS = "default-embedding";
export const DEFAULT_MANAGED_EMBED_MODEL = "text-embedding-3-small";
export const DEFAULT_MANAGED_EMBED_DIM = 1536;

const UNSET_SENTINEL = "__PS_UNSET__";
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function trimmed(value: string | undefined): string | undefined {
    const t = value?.trim();
    return t ? t : undefined;
}

/** Like `trimmed`, but the deploy sentinel also means unset. */
function setting(value: string | undefined): string | undefined {
    const t = trimmed(value);
    return t === UNSET_SENTINEL ? undefined : t;
}

function positiveInteger(raw: string | undefined, name: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0 || n > max) {
        throw new Error(`${name} must be a positive integer of at most ${max}, got ${JSON.stringify(raw)}`);
    }
    return n;
}

function httpFromEnv(env: Record<string, string | undefined>, stem: string): HttpEmbeddingEndpointConfig | undefined {
    const url = trimmed(env[`${stem}_URL`]);
    const model = trimmed(env[`${stem}_MODEL`]);
    const dim = Number.parseInt(trimmed(env[`${stem}_DIM`]) ?? "", 10);
    // The embedder needs all three of url/model/dim. Anything missing ⇒ omit it
    // (search degrades to lexical-only) rather than crashing the worker.
    if (!url || !model || !Number.isFinite(dim) || dim <= 0) return undefined;

    const embed: HttpEmbeddingEndpointConfig = { url, model, dim };
    const apiKey = trimmed(env[`${stem}_API_KEY`]);
    if (apiKey) embed.apiKey = apiKey;
    const apiKeyHeader = trimmed(env[`${stem}_API_KEY_HEADER`]);
    if (apiKeyHeader) embed.apiKeyHeader = apiKeyHeader;
    // `bearer` controls whether the key is sent as "Bearer <key>". Explicit env
    // wins; otherwise infer it for an Authorization header (OpenAI-style), where
    // the bearer prefix is required, but not for the Azure "api-key" default.
    const bearerRaw = trimmed(env[`${stem}_BEARER`])?.toLowerCase();
    if (bearerRaw !== undefined) {
        embed.bearer = TRUE_VALUES.has(bearerRaw);
    } else if (apiKeyHeader?.toLowerCase() === "authorization") {
        embed.bearer = true;
    }
    return embed;
}

/**
 * Build the embedder endpoint from `<stem>_*` env vars, or `undefined` when
 * http mode is selected but incomplete.
 *
 * @throws on an unknown provider, or an invalid managed configuration.
 */
export function embeddingEndpointFromEnv(
    env: Record<string, string | undefined>,
    stem: "HORIZON_EMBED" | "PILOTSWARM_EMBED",
): EmbeddingEndpointConfig | undefined {
    const providerRaw = setting(env[`${stem}_PROVIDER`]);
    const provider = providerRaw?.toLowerCase() ?? "http";
    if (provider === "http") return httpFromEnv(env, stem);
    if (provider !== "managed") {
        throw new Error(`${stem}_PROVIDER must be "http" or "managed", got ${JSON.stringify(providerRaw)}`);
    }

    const alias = setting(env[`${stem}_ALIAS`]) ?? DEFAULT_MANAGED_EMBED_ALIAS;
    const model = setting(env[`${stem}_MODEL`]);
    const dim = positiveInteger(setting(env[`${stem}_DIM`]), `${stem}_DIM`);
    if (alias !== DEFAULT_MANAGED_EMBED_ALIAS && (!model || dim === undefined)) {
        throw new Error(
            `${stem}_ALIAS=${JSON.stringify(alias)} needs ${stem}_MODEL and ${stem}_DIM: ` +
            `only the default alias "${DEFAULT_MANAGED_EMBED_ALIAS}" has known defaults.`,
        );
    }
    // The budget is passed to SQL as an int.
    const tpmBudget = positiveInteger(setting(env[`${stem}_TPM_BUDGET`]), `${stem}_TPM_BUDGET`, 2_147_483_647);
    return {
        provider: "managed",
        alias,
        model: model ?? DEFAULT_MANAGED_EMBED_MODEL,
        dim: dim ?? DEFAULT_MANAGED_EMBED_DIM,
        ...(tpmBudget !== undefined ? { tpmBudget } : {}),
    };
}
