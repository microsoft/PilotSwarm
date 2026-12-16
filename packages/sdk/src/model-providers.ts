/**
 * Model provider registry — loads and resolves multi-provider LLM configuration.
 *
 * Reads a `model_providers.json` file that defines multiple LLM providers
 * (GitHub Copilot, Azure OpenAI, OpenAI, Anthropic, local/Ollama) each with
 * their own endpoints, API keys, and available models.
 *
 * Models are identified by normalized strings: `provider:model`
 * (e.g. `github-copilot:claude-opus-4`, `anthropic:claude-sonnet-4-6`).
 *
 * Secrets use the `env:VAR_NAME` syntax to reference environment variables
 * so keys stay in `.env` files while provider config stays in JSON.
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";

// ─── Types ───────────────────────────────────────────────────────

/** Reasoning effort levels accepted by the Copilot CLI. */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Context-window tier accepted by the Copilot SDK (CLI 1.0.6x+).
 * "default" selects the provider/model's standard tier, which may already
 * be its largest window. "long_context" is an optional extended tier.
 * Numeric capacities, when declared, live in contextWindowSizes.
 */
export type ContextTier = "default" | "long_context";

/** A model entry within a provider. */
export interface ModelEntry {
    /** Model name (deployment name for Azure). */
    name: string;
    /** Short description of when to use this model. */
    description?: string;
    /** Relative cost tier. */
    cost?: "low" | "medium" | "high";
    /** Optional reasoning effort levels exposed in the UI for this model. */
    supportedReasoningEfforts?: ReasoningEffort[];
    /** Optional default reasoning effort when creating sessions. */
    defaultReasoningEffort?: ReasoningEffort;
    /** Optional context-window tiers exposed in the UI for this model. */
    supportedContextTiers?: ContextTier[];
    /** Optional default context tier when creating sessions (prefer "default", the smaller window). */
    defaultContextTier?: ContextTier;
    /** Optional token capacity for each supported context-window tier. */
    contextWindowSizes?: Partial<Record<ContextTier, number>>;
    /**
     * Vision support for a BYOK model.
     *
     * Only ever needed for a non-Copilot provider. The Copilot catalog
     * reports vision itself through `capabilities.supports.vision`, but an
     * OpenAI-compatible provider (Fireworks, a local vLLM) appears in no
     * catalog at all — so without a declaration here `getModelVisionInfo`
     * cannot find an entry, reports `vision: false`, and every attachment is
     * dropped as `no_vision_support` before its bytes are even fetched.
     *
     * Declaring it for a model that cannot actually see turns a clean refusal
     * into a provider error, so state it only where it is true.
     */
    vision?: ModelVisionCapability;
    /**
     * Request format for this model only. It wins over the provider's
     * `wireApi`. Leave it out to use the provider's value.
     *
     * Allowed only on `openai`, `openai-proxy`, `azure`, and `foundry-wif`
     * providers. Azure GPT-5.6 needs "responses" when it gets tools and
     * reasoning together, while GPT-5.4 models under the same provider stay
     * on "completions".
     */
    wireApi?: "completions" | "responses";
    toolCatalog?: ToolCatalogCapability;
}

/** Metadata for a Workflow Decision model; transport and credentials belong to the provider. */
export type DecisionModelEntry = Pick<ModelEntry, "name" | "description">;

export interface ToolCatalogCapability {
    maxDeclarations: number;
    overflowStrategy: "typed-dispatch";
}

/** What a BYOK model accepts when it can see images. Limits are optional. */
export interface ModelVisionCapability {
    maxImages?: number;
    maxImageBytes?: number;
    supportedMediaTypes?: string[];
}

/**
 * Provider types a model catalog may declare.
 *
 * `openai-proxy` is an OPT-IN variant of `openai`. On the wire it is exactly
 * an OpenAI-shaped endpoint — the resolved SDK provider config says `openai`,
 * because the Copilot SDK's own union has no other value. The single
 * difference: PilotSwarm appends the session's reasoning effort to `baseUrl`
 * as a path segment (`<baseUrl>/x-reasoning-effort/high`), because the child
 * process that builds the HTTP request drops `reasoning_effort` for every
 * non-Copilot provider and the url is the only thing that survives untouched.
 *
 * Declaring `openai-proxy` is a PROMISE that whatever is at `baseUrl` strips
 * that segment back off before the real provider sees it. The reference
 * implementation is `deploy/openai-compat-proxy.mjs` in the grimfanda repo.
 * Point `openai-proxy` at a raw provider and every request with an effort set
 * 404s, because no provider serves a route under `/x-reasoning-effort/high`.
 *
 * Note where the segment lands. It is appended to the END of `baseUrl`, and
 * the runtime then appends its own route, so a `baseUrl` with a path of its
 * own puts the segment in the MIDDLE of the request path:
 *
 *   http://127.0.0.1:8787      ->  /x-reasoning-effort/high/chat/completions
 *   http://127.0.0.1:8787/v1   ->  /v1/x-reasoning-effort/high/chat/completions
 *
 * A stripper that anchors its match to the front of the path handles only the
 * first. Match the segment wherever it appears.
 *
 * `github`, `openai`, `azure`, `anthropic`, and `anthropic-wif` behave exactly
 * as they always have. Nothing is encoded for them.
 *
 * `anthropic-wif` is Anthropic reached with Workload Identity Federation
 * rather than a key. On the wire it is `anthropic`, for the same reason
 * `openai-proxy` is `openai`: the Copilot SDK's union has no other value. The
 * one difference is where the credential comes from — there is none to store,
 * and the worker mints a short-lived token per request from the identity its
 * own platform issues it. See `wif-credentials.ts`.
 *
 * `foundry-wif` reaches Azure AI Foundry's OpenAI-shaped data plane using an
 * Entra token minted from the worker's workload identity.
 */
export type ProviderType = "github" | "azure" | "openai" | "openai-proxy" | "anthropic" | "anthropic-wif" | "foundry-wif" | "typesafe";

/**
 * Types that authenticate as the worker itself, with nothing stored.
 *
 * Every place that asks "is there a key for this provider?" has to ask this
 * first, or it concludes there is no credential and drops the provider.
 * Having no key is the design, not a misconfiguration: the credential is a
 * token minted at the moment of use.
 */
export function providerTypeUsesWorkloadIdentity(type: ProviderType | string | undefined | null): boolean {
    return type === "anthropic-wif" || type === "foundry-wif";
}

/**
 * The value the Copilot SDK understands. Its own union is `openai | azure |
 * anthropic`; every PilotSwarm-only refinement is mapped down here, at the one
 * place that knows about all of them, and never leaks past it.
 */
export function toSdkProviderType(type: ProviderType): "openai" | "azure" | "anthropic" {
    if (type === "openai-proxy") return "openai";
    if (type === "anthropic-wif") return "anthropic";
    if (type === "foundry-wif") return "openai";
    // `typesafe` is Decision-only (validateTypeSafeProvider): the value only carries its base URL and key to the adapter.
    if (type === "typesafe") return "openai";
    return type as "openai" | "azure" | "anthropic";
}

/** A single backend endpoint entry inside `ModelProviderConfig.endpoints`. */
export interface ModelProviderEndpointConfig {
    /** API endpoint URL (same format as `ModelProviderConfig.baseUrl`). */
    baseUrl: string;
    /** Optional per-endpoint API key (`env:VAR_NAME` supported). Ignored on workload-identity providers. */
    apiKey?: string;
    /** Optional Azure API version override (type=azure only). */
    apiVersion?: string;
    /** Optional extra non-secret HTTP headers merged on top of provider-level headers. */
    headers?: Record<string, string>;
}

export type ModelProviderEndpointEntry = string | ModelProviderEndpointConfig;

/** A single provider entry in model_providers.json. */
export interface ModelProviderConfig {
    /** Unique identifier for this provider (e.g. "azure-openai", "github-copilot"). */
    id: string;
    /** Provider type. See ProviderType — `openai-proxy` is opt-in and has a contract. */
    type: ProviderType;
    /**
     * GitHub token (type=github only). Supports `env:VAR_NAME` syntax.
     * When type=github, the SDK uses the Copilot API — no baseUrl needed.
     */
    githubToken?: string;
    /**
     * API endpoint URL. Required for non-github providers (unless `endpoints` is provided).
     * For Azure: base URL without /deployments/ (e.g. https://resource.openai.azure.com/openai)
     * For OpenAI: https://api.openai.com/v1
     * For Anthropic: https://api.anthropic.com
     */
    baseUrl?: string;
    /**
     * Optional list of backend endpoints for session-sticky load balancing
     * across regions or accounts under one logical provider and budget.
     * Backward-compatible: when omitted, `baseUrl` is used as the sole endpoint.
     */
    endpoints?: ModelProviderEndpointEntry[];
    /** API key. Supports `env:VAR_NAME` syntax. */
    apiKey?: string;
    /** Azure API version (type=azure only). Defaults to "2024-10-21". */
    apiVersion?: string;
    /**
     * OpenAI-compatible request format. Defaults to the SDK's Chat Completions
     * API. A model's own `wireApi` wins over this one.
     */
    wireApi?: "completions" | "responses";
    /**
     * Extra HTTP headers sent on every model request to this provider, for an
     * endpoint that needs a fixed header besides the credential (an
     * integration id, an API-gateway routing header).
     *
     * Values are plain strings, sent exactly as written. An `env:` reference
     * is refused, and so is a credential header (`Authorization`, `api-key`,
     * `x-api-key`). The headers go wherever an instance of the type points,
     * and a personal instance may point at a `baseUrl` its owner chose, so
     * nothing secret may be put here. The credential comes from `apiKey`, the
     * instance, or workload identity.
     *
     * Every shared and personal instance of the type sends the same headers;
     * an instance cannot add or change them. Not allowed on `github`
     * providers: the native Copilot transport takes no provider config.
     */
    headers?: Record<string, string>;
    /**
     * Available chat models. Can be plain strings (legacy) or ModelEntry objects. A Decision-only type uses an empty
     * array: a release before Decision support iterates this field and cannot load an entry without it.
     */
    models?: (string | ModelEntry)[];
    /** Workflow Decision models, kept separate from every chat lookup and default. */
    decisionModels?: DecisionModelEntry[];
}

type CatalogProviderConfig = ModelProviderConfig & {
    models: NonNullable<ModelProviderConfig["models"]>;
    /** Internal CMS incarnation added only by buildRuntimeRegistry. */
    providerInstanceId?: string;
};

/** Top-level model_providers.json schema. */
export interface ModelProvidersFile {
    providers: ModelProviderConfig[];
    /** Default model in `provider:model` format. */
    defaultModel?: string;
}

/** A fully-resolved model descriptor for display and selection. */
export interface ModelDescriptor {
    /** Normalized ID: `provider:model` */
    qualifiedName: string;
    /** Raw model name (for SDK config). */
    modelName: string;
    /** Provider ID. */
    providerId: string;
    /** Provider type. See ProviderType. */
    providerType: ProviderType;
    /** Short description of when to use this model. */
    description?: string;
    /** Relative cost tier. */
    cost?: "low" | "medium" | "high";
    /** Optional reasoning effort levels exposed in the UI for this model. */
    supportedReasoningEfforts?: ReasoningEffort[];
    /** Optional default reasoning effort when creating sessions. */
    defaultReasoningEffort?: ReasoningEffort;
    /** Optional context-window tiers exposed in the UI for this model. */
    supportedContextTiers?: ContextTier[];
    /** Optional default context tier when creating sessions. */
    defaultContextTier?: ContextTier;
    /** Optional token capacity for each supported context-window tier. */
    contextWindowSizes?: Partial<Record<ContextTier, number>>;
    /** Declared vision support — see ModelEntry.vision. */
    vision?: ModelVisionCapability;
    /** The model's own request format — see ModelEntry.wireApi. */
    wireApi?: "completions" | "responses";
    toolCatalog?: ToolCatalogCapability;
}

/** The Decision catalog exposes identity and description, not chat capabilities. */
export type DecisionModelDescriptor = Pick<
    ModelDescriptor,
    "qualifiedName" | "modelName" | "providerId" | "providerType" | "description"
>;

/** Resolved provider info for a specific model — ready to use. */
export interface ResolvedProvider {
    /** The provider ID from model_providers.json. */
    providerId: string;
    /** Internal CMS provider incarnation when this came from a runtime instance. */
    providerInstanceId?: string;
    /** CMS provider-row version used to bind one credential rotation to one claim. */
    providerUpdatedAt?: string;
    /** Provider type as DECLARED — `openai-proxy` stays distinguishable here. */
    type: ProviderType;
    /** Raw model name (for SDK config). */
    modelName: string;
    /** Resolved GitHub token (type=github only). */
    githubToken?: string;
    /**
     * True when this provider authenticates as the worker rather than with a
     * key, so `sdkProvider` carries no `apiKey` and is incomplete on its own.
     * Whoever hands it to the Copilot SDK attaches the token callback — see
     * `SessionManager._resolveProviderConfig`. Nothing here holds a token:
     * this object is built on the request path and must stay comparable and
     * loggable.
     */
    usesWorkloadIdentity?: boolean;
    toolCatalog?: ToolCatalogCapability;
    /**
     * Copilot SDK ProviderConfig — passed to SessionConfig.provider.
     * Undefined for type=github (uses githubToken instead).
     *
     * The type here is the SDK's own union, which knows nothing about
     * `openai-proxy` or `anthropic-wif`; those are mapped by
     * `toSdkProviderType` in `resolve()` and must never leak into this object.
     */
    sdkProvider?: {
        type: "openai" | "azure" | "anthropic";
        baseUrl: string;
        wireApi?: "completions" | "responses";
        apiKey?: string;
        azure?: { apiVersion?: string };
        /** A copy of the type's `headers` — see ModelProviderConfig.headers. */
        headers?: Record<string, string>;
    };
}

// ─── Request format ──────────────────────────────────────────────

const WIRE_APIS = new Set(["completions", "responses"]);

export function normalizeToolCatalog(value: unknown, label = "model"): ToolCatalogCapability | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`Invalid toolCatalog on ${label}: expected an object.`);
    }
    const config = value as Record<string, unknown>;
    if (!Number.isSafeInteger(config.maxDeclarations) || (config.maxDeclarations as number) < 1
        || config.overflowStrategy !== "typed-dispatch"
        || Object.keys(config).some(key => key !== "maxDeclarations" && key !== "overflowStrategy")) {
        throw new Error(`Invalid toolCatalog on ${label}: use a positive integer maxDeclarations and overflowStrategy "typed-dispatch".`);
    }
    return { maxDeclarations: config.maxDeclarations as number, overflowStrategy: "typed-dispatch" };
}

/**
 * The request format for one model. The model's own `wireApi` wins, then the
 * provider's. Undefined when neither is set: the caller then leaves the key
 * out, and the Copilot SDK uses its default.
 */
export function effectiveWireApi(
    provider: Pick<ModelProviderConfig, "wireApi">,
    descriptor: Pick<ModelDescriptor, "wireApi"> | undefined,
): "completions" | "responses" | undefined {
    return descriptor?.wireApi ?? provider.wireApi;
}

/**
 * Check a model's `wireApi` once, when the registry is built. A bad value
 * fails here, by name, instead of on the first request.
 */
function validateModelWireApi(provider: ModelProviderConfig, qualified: string, wireApi: unknown): void {
    if (typeof wireApi !== "string" || !WIRE_APIS.has(wireApi)) {
        throw new Error(
            `Invalid wireApi ${JSON.stringify(wireApi)} on model ${qualified}: use "completions" or "responses".`,
        );
    }
    // Only an OpenAI-shaped endpoint has a choice of request format.
    const sdkType = toSdkProviderType(provider.type);
    if (sdkType !== "openai" && sdkType !== "azure") {
        throw new Error(
            `Invalid wireApi on model ${qualified}: provider type "${provider.type}" does not support it. ` +
            `Only openai, openai-proxy, azure and foundry-wif providers do.`,
        );
    }
}

// ─── Request headers ─────────────────────────────────────────────

/** RFC 9110 field-name characters. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Header names a provider's `headers` may not set. The first four carry a
 * credential, which has its own field; the rest belong to the HTTP client.
 */
const RESERVED_HEADERS = new Set([
    "authorization", "proxy-authorization", "api-key", "x-api-key",
    "host", "content-length", "content-type", "transfer-encoding", "connection",
]);

/**
 * Check a provider's `headers` once, when the registry is built. A bad entry
 * fails the load by provider id instead of failing a request later.
 */
function validateProviderHeaders(provider: ModelProviderConfig): void {
    const headers: unknown = provider.headers;
    if (headers === undefined) return;
    const label = `provider ${JSON.stringify(provider.id)}`;
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
        throw new Error(`Invalid headers on ${label}: expected an object of header names to string values.`);
    }
    if (provider.type === "github") {
        throw new Error(
            `Invalid headers on ${label}: github providers use the native Copilot transport, which sends no provider headers.`,
        );
    }
    const seen = new Set<string>();
    for (const [name, value] of Object.entries(headers)) {
        const lower = name.toLowerCase();
        if (!HEADER_NAME.test(name)) {
            throw new Error(`Invalid headers on ${label}: ${JSON.stringify(name)} is not a valid header name.`);
        }
        if (RESERVED_HEADERS.has(lower)) {
            throw new Error(
                `Invalid headers on ${label}: ${JSON.stringify(name)} may not be set here. ` +
                `A credential comes from apiKey, the provider instance or workload identity.`,
            );
        }
        if (seen.has(lower)) {
            throw new Error(`Invalid headers on ${label}: ${JSON.stringify(name)} appears twice (header names ignore case).`);
        }
        seen.add(lower);
        if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
            throw new Error(`Invalid headers on ${label}: the value of ${JSON.stringify(name)} must be a single-line string.`);
        }
        if (value.trim().toLowerCase().startsWith("env:")) {
            throw new Error(
                `Invalid headers on ${label}: the value of ${JSON.stringify(name)} is an env: reference. ` +
                `Header values are sent as written and may not hold a secret.`,
            );
        }
    }
}

/**
 * The headers to put on a provider's SDK config: a copy, so a caller that
 * edits its config cannot change the registry. Undefined when there are none,
 * so the caller leaves the key out.
 */
export function providerHeaders(provider: Pick<ModelProviderConfig, "headers">): Record<string, string> | undefined {
    if (!provider.headers || Object.keys(provider.headers).length === 0) return undefined;
    return { ...provider.headers };
}

function mergeHeadersCaseInsensitive(
    base?: Record<string, string>,
    override?: Record<string, string>,
): Record<string, string> | undefined {
    if (!base && !override) return undefined;
    const out: Record<string, string> = {};
    const keyByLower = new Map<string, string>();
    for (const src of [base, override]) {
        if (!src) continue;
        for (const [k, v] of Object.entries(src)) {
            const lower = k.toLowerCase();
            const existingKey = keyByLower.get(lower);
            if (existingKey && existingKey !== k) {
                delete out[existingKey];
            }
            keyByLower.set(lower, k);
            out[k] = v;
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function validateTypeSafeUrl(rawUrl: string, label: string): void {
    let url: URL | null = null;
    try { url = new URL(String(rawUrl)); } catch { /* reported below */ }
    const path = url ? url.pathname.replace(/\/$/, "") : "";
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !path.endsWith("/v1")) {
        throw new Error(`Invalid baseUrl on ${label}: a typesafe provider needs an HTTPS base URL ending in /v1, such as https://api.typesafe.ai/v1.`);
    }
}

/**
 * A `typesafe` type (TypeSafe's System One API, for example Jev) serves Workflow decisions only: it declares at least one
 * `decisionModels` entry and no chat `models`, and its `baseUrl` is HTTPS and ends in `/v1`. Adding it to the file is the
 * operator's decision to send Decision states to TypeSafe.
 */
function validateTypeSafeProvider(provider: ModelProviderConfig): void {
    if (provider.type !== "typesafe") return;
    const label = `provider ${JSON.stringify(provider.id)}`;
    if (Array.isArray(provider.models) && provider.models.length > 0) {
        throw new Error(`Invalid ${label}: a typesafe provider serves Workflow decisions only; list its models under decisionModels, not models.`);
    }
    if (!Array.isArray(provider.decisionModels) || provider.decisionModels.length === 0) {
        throw new Error(`Invalid ${label}: a typesafe provider needs at least one decisionModels entry.`);
    }
    if (provider.baseUrl !== undefined) {
        validateTypeSafeUrl(provider.baseUrl, label);
    }
    if (Array.isArray(provider.endpoints)) {
        for (const [index, raw] of provider.endpoints.entries()) {
            const url = typeof raw === "string" ? raw : raw?.baseUrl;
            if (url !== undefined) {
                validateTypeSafeUrl(url, `endpoint ${index} on ${label}`);
            }
        }
    }
}

function validateProviderEndpoints(provider: ModelProviderConfig): void {
    const endpoints: unknown = provider.endpoints;
    if (endpoints === undefined) return;
    const label = `provider ${JSON.stringify(provider.id)}`;
    if (provider.type === "github") {
        throw new Error(
            `Invalid endpoints on ${label}: github providers use the native Copilot transport and do not accept endpoints.`,
        );
    }
    if (!Array.isArray(endpoints) || endpoints.length === 0) {
        throw new Error(`Invalid endpoints on ${label}: expected a non-empty array of endpoint URLs or endpoint objects.`);
    }
    for (const [index, raw] of endpoints.entries()) {
        const entryLabel = `endpoint ${index} on ${label}`;
        if (typeof raw === "string") {
            const trimmed = raw.trim();
            if (!trimmed) {
                throw new Error(`Invalid ${entryLabel}: expected a non-empty baseUrl string.`);
            }
            let parsed: URL | null = null;
            try { parsed = new URL(trimmed); } catch { /* reported below */ }
            if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
                throw new Error(`Invalid ${entryLabel}: ${JSON.stringify(trimmed)} is not a valid HTTP(S) URL.`);
            }
            continue;
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new Error(`Invalid ${entryLabel}: expected a URL string or an object with baseUrl.`);
        }
        const entry = raw as Record<string, unknown>;
        for (const key of Object.keys(entry)) {
            if (key !== "baseUrl" && key !== "apiKey" && key !== "apiVersion" && key !== "headers") {
                throw new Error(`Invalid ${key} on ${entryLabel}: only baseUrl, apiKey, apiVersion, and headers are allowed.`);
            }
        }
        if (typeof entry.baseUrl !== "string" || !entry.baseUrl.trim()) {
            throw new Error(`Invalid baseUrl on ${entryLabel}: expected a non-empty string.`);
        }
        let parsed: URL | null = null;
        try { parsed = new URL(entry.baseUrl.trim()); } catch { /* reported below */ }
        if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
            throw new Error(`Invalid baseUrl on ${entryLabel}: ${JSON.stringify(entry.baseUrl)} is not a valid HTTP(S) URL.`);
        }
        if (entry.apiKey !== undefined && typeof entry.apiKey !== "string") {
            throw new Error(`Invalid apiKey on ${entryLabel}: expected a string.`);
        }
        if (entry.apiVersion !== undefined && typeof entry.apiVersion !== "string") {
            throw new Error(`Invalid apiVersion on ${entryLabel}: expected a string.`);
        }
        if (entry.headers !== undefined) {
            validateProviderHeaders({
                id: `${provider.id}[endpoint:${index}]`,
                type: provider.type,
                headers: entry.headers as Record<string, string>,
            });
        }
    }
}

/**
 * Normalize `provider.baseUrl` + `provider.endpoints` into an ordered,
 * deduplicated list of endpoint configs. When only `baseUrl` is configured,
 * returns a single-element array identical to legacy behavior.
 */
export function normalizeProviderEndpoints(
    provider: Pick<ModelProviderConfig, "baseUrl" | "endpoints" | "apiKey" | "apiVersion" | "headers">,
): ModelProviderEndpointConfig[] {
    const result: ModelProviderEndpointConfig[] = [];
    const indexByKey = new Map<string, number>();
    const upsert = (ep: ModelProviderEndpointConfig) => {
        const trimmed = ep.baseUrl.trim();
        if (!trimmed) return;
        const normKey = trimmed.replace(/\/+$/, "");
        const existingIdx = indexByKey.get(normKey);
        if (existingIdx !== undefined) {
            const existing = result[existingIdx];
            result[existingIdx] = {
                baseUrl: existing.baseUrl,
                ...(existing.apiKey !== undefined ? { apiKey: existing.apiKey } : {}),
                ...(ep.apiKey !== undefined ? { apiKey: ep.apiKey } : {}),
                ...(existing.apiVersion !== undefined ? { apiVersion: existing.apiVersion } : {}),
                ...(ep.apiVersion !== undefined ? { apiVersion: ep.apiVersion } : {}),
                ...(existing.headers || ep.headers ? { headers: mergeHeadersCaseInsensitive(existing.headers, ep.headers) } : {}),
            };
            return;
        }
        indexByKey.set(normKey, result.length);
        result.push({
            baseUrl: trimmed,
            ...(ep.apiKey !== undefined ? { apiKey: ep.apiKey } : {}),
            ...(ep.apiVersion !== undefined ? { apiVersion: ep.apiVersion } : {}),
            ...(ep.headers ? { headers: { ...ep.headers } } : {}),
        });
    };

    if (typeof provider.baseUrl === "string" && provider.baseUrl.trim()) {
        upsert({ baseUrl: provider.baseUrl });
    }
    if (Array.isArray(provider.endpoints)) {
        for (const raw of provider.endpoints) {
            if (typeof raw === "string") {
                upsert({ baseUrl: raw });
            } else if (raw && typeof raw === "object" && typeof raw.baseUrl === "string") {
                upsert(raw);
            }
        }
    }
    return result;
}

function validateDecisionModels(provider: ModelProviderConfig): void {
    const models: unknown = provider.decisionModels;
    if (models === undefined) return;
    const label = `provider ${JSON.stringify(provider.id)}`;
    if (!Array.isArray(models)) {
        throw new Error(`Invalid decisionModels on ${label}: expected an array of objects with name and optional description.`);
    }
    for (const [index, entry] of models.entries()) {
        const model: unknown = entry;
        const modelLabel = `Decision model ${index} on ${label}`;
        if (!model || typeof model !== "object" || Array.isArray(model)) {
            throw new Error(`Invalid ${modelLabel}: expected an object with name and optional description.`);
        }
        for (const key of Object.keys(model)) {
            if (key !== "name" && key !== "description") {
                throw new Error(`Invalid ${key} on ${modelLabel}: only name and description are allowed.`);
            }
        }
        if (!("name" in model) || typeof model.name !== "string" || !model.name.trim()) {
            throw new Error(`Invalid name on ${modelLabel}: expected a non-empty string.`);
        }
        if ("description" in model && model.description !== undefined && typeof model.description !== "string") {
            throw new Error(`Invalid description on ${modelLabel}: expected a string.`);
        }
    }
}

// ─── Registry ────────────────────────────────────────────────────

/**
 * ModelProviderRegistry — loaded once at worker startup.
 * Maps normalized `provider:model` strings to their provider configs.
 */
export class ModelProviderRegistry {
    private providers: CatalogProviderConfig[];
    /** Qualified name → ModelDescriptor */
    private descriptors = new Map<string, ModelDescriptor>();
    /** Qualified name → ModelProviderConfig */
    private qualifiedToProvider = new Map<string, CatalogProviderConfig>();
    /** Bare model name → first matching qualified name (for backwards compat). */
    private bareToQualified = new Map<string, string>();
    private decisionDescriptors = new Map<string, DecisionModelDescriptor>();
    private qualifiedDecisionToProvider = new Map<string, CatalogProviderConfig>();
    private bareDecisionToQualified = new Map<string, string>();
    private _defaultModel: string | undefined;
    private _allDescriptors: ModelDescriptor[] = [];
    private _allDecisionDescriptors: DecisionModelDescriptor[] = [];

    constructor(config: ModelProvidersFile, opts: { keepUncredentialed?: boolean } = {}) {
        const configuredDefaultModel = config.defaultModel;
        this._defaultModel = configuredDefaultModel;

        // Checked before the credential filter below, so a bad entry fails
        // the load whether or not its key happens to be set.
        for (const p of config.providers) {
            validateProviderHeaders(p);
            validateProviderEndpoints(p);
            validateDecisionModels(p);
            validateTypeSafeProvider(p);
        }

        // Filter to providers whose credentials are actually available.
        // GitHub providers are kept even without an env token because a
        // per-user key may be supplied later from CMS, and the UX should
        // still show configured GitHub models. GitHub credential enforcement
        // happens when creating/resuming a GitHub-backed session.
        //
        // `keepUncredentialed` is how provider budgets read this file: there
        // an entry is a TYPE — a template describing what an instance of it
        // offers — and the credentials live on the instances in the database,
        // not here. Dropping a type because the file carries no key for it
        // would hide every model a runtime-created provider of that type can
        // serve. See docs/proposals/providers-and-budgets.md.
        this.providers = (opts.keepUncredentialed
            ? config.providers.slice()
            : config.providers.filter(p => {
                if (p.type === "github") {
                    return true;
                }
                // A workload-identity type has no key to find, and looking
                // for one drops the only kind of provider that is correctly
                // configured with nothing in the file.
                if (providerTypeUsesWorkloadIdentity(p.type)) {
                    return true;
                }
                if (resolveEnvValue(p.apiKey)) return true;
                const eps = normalizeProviderEndpoints(p);
                return eps.some((ep) => !!resolveEnvValue(ep.apiKey));
            }))
            .map(p => {
                const eps = p.type === "github" ? [] : normalizeProviderEndpoints(p);
                return {
                    ...p,
                    ...(p.baseUrl || eps.length === 0 ? {} : { baseUrl: eps[0].baseUrl }),
                    models: p.models ?? [],
                };
            });

        // Build lookups
        for (const p of this.providers) {
            for (const m of p.models) {
                const entry: ModelEntry = typeof m === "string" ? { name: m } : m;
                const supportedReasoningEfforts = normalizeReasoningEfforts(entry.supportedReasoningEfforts);
                const defaultReasoningEffort = supportedReasoningEfforts.includes(entry.defaultReasoningEffort as ReasoningEffort)
                    ? entry.defaultReasoningEffort
                    : undefined;
                const supportedContextTiers = normalizeContextTiers(entry.supportedContextTiers);
                // Default to the smaller window: an explicit valid default wins,
                // otherwise "default" whenever tiers are offered at all.
                const defaultContextTier = supportedContextTiers.length > 0
                    ? (supportedContextTiers.includes(entry.defaultContextTier as ContextTier)
                        ? entry.defaultContextTier
                        : "default")
                    : undefined;
                const contextWindowSizes = normalizeContextWindowSizes(entry.contextWindowSizes, supportedContextTiers);
                const qualified = `${p.id}:${entry.name}`;
                if (entry.wireApi !== undefined) validateModelWireApi(p, qualified, entry.wireApi);
                const toolCatalog = normalizeToolCatalog(entry.toolCatalog, qualified);
                if (toolCatalog && (!["openai", "azure"].includes(toSdkProviderType(p.type))
                    || ![undefined, "completions"].includes(effectiveWireApi(p, entry)))) {
                    throw new Error(`Invalid toolCatalog on ${qualified}: typed-dispatch requires an OpenAI-compatible Chat Completions endpoint.`);
                }
                const desc: ModelDescriptor = {
                    qualifiedName: qualified,
                    modelName: entry.name,
                    providerId: p.id,
                    providerType: p.type,
                    description: entry.description,
                    cost: entry.cost,
                    ...(supportedReasoningEfforts.length > 0 ? { supportedReasoningEfforts } : {}),
                    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
                    ...(supportedContextTiers.length > 0 ? { supportedContextTiers } : {}),
                    ...(defaultContextTier ? { defaultContextTier } : {}),
                    ...(Object.keys(contextWindowSizes).length > 0 ? { contextWindowSizes } : {}),
                    ...(entry.vision ? { vision: entry.vision } : {}),
                    ...(entry.wireApi !== undefined ? { wireApi: entry.wireApi } : {}),
                    ...(toolCatalog ? { toolCatalog } : {}),
                };
                this.descriptors.set(qualified, desc);
                this.qualifiedToProvider.set(qualified, p);
                this._allDescriptors.push(desc);

                // First provider to register a bare name wins
                if (!this.bareToQualified.has(entry.name)) {
                    this.bareToQualified.set(entry.name, qualified);
                }
            }
            for (const entry of p.decisionModels ?? []) {
                const qualified = `${p.id}:${entry.name}`;
                const descriptor: DecisionModelDescriptor = {
                    qualifiedName: qualified,
                    modelName: entry.name,
                    providerId: p.id,
                    providerType: p.type,
                    description: entry.description,
                };
                this.decisionDescriptors.set(qualified, descriptor);
                this.qualifiedDecisionToProvider.set(qualified, p);
                this._allDecisionDescriptors.push(descriptor);
                if (!this.bareDecisionToQualified.has(entry.name)) {
                    this.bareDecisionToQualified.set(entry.name, qualified);
                }
            }
        }

        if (configuredDefaultModel && !this.descriptors.has(configuredDefaultModel)) {
            const availableModels = this._allDescriptors.map(d => d.qualifiedName);
            const availableSummary = availableModels.length > 0
                ? ` Available models: ${availableModels.join(", ")}`
                : " No credentialed models are available after provider filtering.";
            throw new Error(
                `Invalid defaultModel ${JSON.stringify(configuredDefaultModel)} in model provider config.` +
                availableSummary,
            );
        }

    }

    /** Default model in `provider:model` format. */
    get defaultModel(): string | undefined {
        return this._defaultModel;
    }

    /** All model descriptors across all providers. */
    get allModels(): ModelDescriptor[] {
        return [...this._allDescriptors];
    }

    /** All Decision model descriptors, never included in allModels. */
    get allDecisionModels(): DecisionModelDescriptor[] {
        return [...this._allDecisionDescriptors];
    }

    /** All provider configs. */
    get allProviders(): CatalogProviderConfig[] {
        return [...this.providers];
    }

    /**
     * Normalize a model reference to `provider:model` format.
     * Accepts: `provider:model`, bare `model`, or undefined (→ default).
     */
    normalize(ref?: string): string | undefined {
        if (!ref) return this._defaultModel;
        if (ref.includes(":") && this.descriptors.has(ref)) return ref;
        const qualified = this.bareToQualified.get(ref);
        if (qualified) return qualified;
        return undefined;
    }

    /** Get the ModelDescriptor for a model reference. */
    getDescriptor(ref?: string): ModelDescriptor | undefined {
        const q = this.normalize(ref);
        return q ? this.descriptors.get(q) : undefined;
    }

    /** Normalize a Decision reference without a chat default or implicit fallback. */
    normalizeDecision(ref?: string): string | undefined {
        if (!ref) return undefined;
        if (ref.includes(":") && this.decisionDescriptors.has(ref)) return ref;
        return this.bareDecisionToQualified.get(ref);
    }

    getDecisionDescriptor(ref?: string): DecisionModelDescriptor | undefined {
        const q = this.normalizeDecision(ref);
        return q ? this.decisionDescriptors.get(q) : undefined;
    }

    resolveDecision(ref?: string): ResolvedProvider | undefined {
        const q = this.normalizeDecision(ref);
        if (!q) return undefined;
        const provider = this.qualifiedDecisionToProvider.get(q);
        const descriptor = this.decisionDescriptors.get(q);
        return provider && descriptor ? this.resolveCatalogProvider(provider, descriptor) : undefined;
    }

    hasDecisionModel(ref: string): boolean {
        return this.normalizeDecision(ref) !== undefined;
    }

    /**
     * Resolve the provider for a model reference.
     * Accepts `provider:model` or bare `model` name.
     */
    resolve(ref?: string): ResolvedProvider | undefined {
        const q = this.normalize(ref);
        if (!q) return undefined;

        const provider = this.qualifiedToProvider.get(q);
        const desc = this.descriptors.get(q);
        if (!provider || !desc) return undefined;

        if (provider.type !== "github" && Array.isArray(provider.endpoints) && provider.endpoints.length > 0) {
            return this.resolveEndpoints(q)[0];
        }
        return this.resolveCatalogProvider(provider, desc);
    }

    /**
     * Resolve all configured backend endpoints for a model reference.
     *
     * For single-endpoint providers (and `github`), returns a 1-element array
     * matching `resolve(ref)`. For providers with `endpoints[]`, returns one
     * `ResolvedProvider` per usable endpoint in declaration order so callers
     * can perform session-sticky endpoint placement.
     */
    resolveEndpoints(ref?: string): ResolvedProvider[] {
        const q = this.normalize(ref);
        if (!q) return [];

        const provider = this.qualifiedToProvider.get(q);
        const desc = this.descriptors.get(q);
        if (!provider || !desc) return [];

        if (provider.type === "github") {
            const single = this.resolveCatalogProvider(provider, desc);
            return single ? [single] : [];
        }

        const endpoints = normalizeProviderEndpoints(provider);
        if (endpoints.length === 0) {
            const single = this.resolveCatalogProvider(provider, desc);
            return single ? [single] : [];
        }

        const usesWorkloadIdentity = providerTypeUsesWorkloadIdentity(provider.type);
        const resolved: ResolvedProvider[] = [];
        for (const ep of endpoints) {
            const effectiveApiKey = usesWorkloadIdentity
                ? undefined
                : resolveEnvValue(ep.apiKey ?? provider.apiKey);
            if (!usesWorkloadIdentity && !effectiveApiKey && (ep.apiKey !== undefined || provider.apiKey !== undefined)) {
                continue;
            }
            const mergedHeaders = mergeHeadersCaseInsensitive(provider.headers, ep.headers);
            const entry = this.resolveCatalogProvider({
                ...provider,
                baseUrl: ep.baseUrl,
                ...(ep.apiKey !== undefined ? { apiKey: ep.apiKey } : {}),
                ...(ep.apiVersion !== undefined ? { apiVersion: ep.apiVersion } : {}),
                ...(mergedHeaders ? { headers: mergedHeaders } : {}),
            }, desc);
            if (entry) resolved.push(entry);
        }
        return resolved;
    }

    private resolveCatalogProvider(provider: CatalogProviderConfig, desc: ModelDescriptor): ResolvedProvider | undefined {
        if (provider.type === "github") {
            return {
                providerId: provider.id,
                ...(provider.providerInstanceId ? { providerInstanceId: provider.providerInstanceId } : {}),
                type: "github",
                modelName: desc.modelName,
                githubToken: resolveEnvValue(provider.githubToken),
            };
        }

        const baseUrl = provider.baseUrl;
        if (!baseUrl) return undefined;

        const resolvedUrl = provider.type === "azure" && !baseUrl.includes("/deployments/")
            ? `${baseUrl.replace(/\/+$/, "")}/deployments/${desc.modelName}`
            : baseUrl;

        // `openai-proxy` and `anthropic-wif` are PilotSwarm-only distinctions.
        // The Copilot SDK's provider union is openai | azure | anthropic, so
        // they are mapped back right here and never reach the SDK. The
        // declared type survives on `type` above, which is what the effort
        // encoding and the credential decision below read.
        const sdkProviderType = toSdkProviderType(provider.type);
        const usesWorkloadIdentity = providerTypeUsesWorkloadIdentity(provider.type);
        const wireApi = effectiveWireApi(provider, desc);
        const headers = providerHeaders(provider);

        return {
            providerId: provider.id,
            ...(provider.providerInstanceId ? { providerInstanceId: provider.providerInstanceId } : {}),
            type: provider.type,
            modelName: desc.modelName,
            ...(usesWorkloadIdentity ? { usesWorkloadIdentity: true } : {}),
            ...(desc.toolCatalog ? { toolCatalog: desc.toolCatalog } : {}),
            sdkProvider: {
                type: sdkProviderType,
                baseUrl: resolvedUrl,
                ...(wireApi ? { wireApi } : {}),
                // Omitted rather than undefined for a workload-identity
                // provider: an `apiKey` key present with no value reads as a
                // broken credential to everything downstream that tests it.
                ...(usesWorkloadIdentity ? {} : { apiKey: resolveEnvValue(provider.apiKey) }),
                ...(provider.type === "azure" && {
                    azure: { apiVersion: provider.apiVersion || "2024-10-21" },
                }),
                ...(headers ? { headers } : {}),
            },
        };
    }

    /** Check if a model reference (qualified or bare) is known. */
    hasModel(ref: string): boolean {
        return this.normalize(ref) !== undefined;
    }

    /** Get models grouped by provider, for display. */
    getModelsByProvider(): Array<{ providerId: string; type: string; models: ModelDescriptor[] }> {
        return this.providers.map(p => ({
            providerId: p.id,
            type: p.type,
            models: this._allDescriptors.filter(d => d.providerId === p.id),
        }));
    }

    getDecisionModelsByProvider(): Array<{ providerId: string; type: string; models: DecisionModelDescriptor[] }> {
        return this.providers.map(p => ({
            providerId: p.id,
            type: p.type,
            models: this._allDecisionDescriptors.filter(d => d.providerId === p.id),
        }));
    }

    /** Get a summary of models suitable for LLM tool consumption. */
    getModelSummaryForLLM(allowedProviderIds?: ReadonlySet<string>): string {
        const lines: string[] = ["Available models (use the qualified name to select):"];
        for (const group of this.getModelsByProvider()) {
            if (allowedProviderIds && !allowedProviderIds.has(group.providerId)) continue;
            lines.push(`\n## ${group.providerId} (${group.type})`);
            for (const m of group.models) {
                const costLabel = m.cost ? ` [cost: ${m.cost}]` : "";
                const reasoningLabel = m.supportedReasoningEfforts?.length
                    ? ` [reasoning: ${m.supportedReasoningEfforts.join(", ")}${m.defaultReasoningEffort ? `; default: ${m.defaultReasoningEffort}` : ""}]`
                    : "";
                const contextTierLabel = m.supportedContextTiers?.length
                    ? ` [context: ${m.supportedContextTiers.join(", ")}${m.defaultContextTier ? `; default: ${m.defaultContextTier}` : ""}]`
                    : "";
                const contextSizeLabel = m.supportedContextTiers?.length && m.contextWindowSizes
                    ? m.supportedContextTiers.filter(tier => m.contextWindowSizes?.[tier] != null)
                        .map(tier => `${tier}: ${m.contextWindowSizes?.[tier]} tokens`).join(", ")
                    : "";
                const desc = m.description ? ` — ${m.description}` : "";
                lines.push(`- ${m.qualifiedName}${costLabel}${reasoningLabel}${contextTierLabel}${contextSizeLabel ? ` [context sizes: ${contextSizeLabel}]` : ""}${desc}`);
            }
        }
        const defaultAllowed = this._defaultModel
            && (!allowedProviderIds || allowedProviderIds.has(this._defaultModel.split(":", 1)[0]));
        lines.push(`\nDefault: ${defaultAllowed ? this._defaultModel : "none"}`);
        return lines.join("\n");
    }
}

// ─── Reasoning effort carried on the provider baseUrl ────────────

/**
 * The path segment that carries a reasoning effort to a stripping proxy.
 *
 * Why the URL, of all places. PilotSwarm takes a per-session reasoning effort
 * and hands it to `@github/copilot-sdk` as `config.reasoningEffort`. The SDK
 * spawns the `@github/copilot` binary, and THAT child process builds the HTTP
 * request. It only emits `reasoning_effort` for the Copilot API (provider
 * `type: github`); for every BYOK provider the field is dropped before the
 * request exists. Measured with an HTTP proxy in front of both Fireworks and
 * Azure AI Foundry: the outbound body carried `model`, `tools`, and nothing
 * else. So the effort has to ride on something the runtime forwards verbatim.
 *
 * It used to ride in the model NAME, as `kimi-k3::effort=high`. That broke
 * hard on @github/copilot 1.0.79, which parses `model:key=value` as its own
 * model-options syntax and rejects unknown keys:
 *
 *     Execution failed: Unknown model option key: effort
 *
 * Every turn with an effort set failed. The old comment argued a colon was
 * safe because no provider id uses one — which checked our naming and not the
 * runtime's, and the runtime is the thing doing the parsing. (Its own valid
 * keys are `defaultReasoningEffort` and `defaultReasoningSummary`; neither
 * puts `reasoning_effort` on a BYOK request, so neither helps here.)
 *
 * The baseUrl path is a better carrier. The runtime treats it as opaque and
 * appends its own route to it, verified end to end:
 *
 *     baseUrl   http://127.0.0.1:8787/x-reasoning-effort/high
 *     proxy saw POST /x-reasoning-effort/high/chat/completions
 *
 * Only providers declared `type: "openai-proxy"` get this — an explicit
 * promise that the server at that baseUrl strips the prefix back off. Every
 * other provider type is left byte-identical, which is what keeps deployments
 * without such a proxy working.
 *
 * The decoder lives in the grimfanda repo, `deploy/openai-compat-proxy.mjs`.
 * Changing this string breaks that proxy — change both together.
 */
export const REASONING_EFFORT_PATH_PREFIX = "/x-reasoning-effort";

/** Matches exactly what `encodeReasoningEffortInBaseUrl` writes, and nothing else. */
const BASE_URL_EFFORT_PATTERN = /^(.*)\/x-reasoning-effort\/([a-z]+)$/;

/**
 * Append a reasoning effort to a provider baseUrl.
 *
 * Returns the url unchanged for an absent or unknown effort, and for a url
 * that already carries one. Low-level: `applyReasoningEffortToProviderConfig`
 * decides WHETHER a provider should be encoded at all.
 */
export function encodeReasoningEffortInBaseUrl(baseUrl: string, effort?: ReasoningEffort | null): string {
    const url = String(baseUrl || "");
    if (!url) return url;
    if (!effort || !REASONING_EFFORTS.has(String(effort))) return url;
    if (decodeReasoningEffortFromBaseUrl(url).reasoningEffort) return url;
    // Trailing slashes are stripped first, or the proxy sees a doubled slash
    // and the prefix no longer matches at the front of the path.
    return `${url.replace(/\/+$/, "")}${REASONING_EFFORT_PATH_PREFIX}/${effort}`;
}

/**
 * Split an encoded effort back off a provider baseUrl.
 *
 * The mirror of `encodeReasoningEffortInBaseUrl`, kept here so the two are
 * verified against each other. Anything that is not an exact
 * `<url>/x-reasoning-effort/<known level>` comes back untouched with a null
 * effort — a real baseUrl must never be truncated by a near-miss.
 */
export function decodeReasoningEffortFromBaseUrl(
    encodedBaseUrl: string,
): { baseUrl: string; reasoningEffort: ReasoningEffort | null } {
    const url = String(encodedBaseUrl || "");
    const match = BASE_URL_EFFORT_PATTERN.exec(url);
    if (!match) return { baseUrl: url, reasoningEffort: null };
    if (!REASONING_EFFORTS.has(match[2])) return { baseUrl: url, reasoningEffort: null };
    return { baseUrl: match[1], reasoningEffort: match[2] as ReasoningEffort };
}

/**
 * The provider config to put on the SDK session config — the whole decision.
 *
 * Encodes ONLY when all of these hold:
 *   1. an effort is set for the session,
 *   2. the model has a catalog entry (nothing is claimed about a model the
 *      registry has never heard of),
 *   3. the provider is declared `type: "openai-proxy"` — an explicit promise
 *      that its `baseUrl` strips the prefix back off. `github`, `openai`,
 *      `azure` and `anthropic` are left byte-identical,
 *   4. the catalog entry DECLARES that effort in `supportedReasoningEfforts`
 *      — sending a level a model does not accept is exactly the 400 this
 *      exists to avoid. Mirrors how an unsupported context tier is dropped.
 *
 * Anything else returns the config unchanged, by identity, so a caller can
 * spread it without allocating.
 */
export function applyReasoningEffortToProviderConfig<T extends { baseUrl?: string } | undefined>(
    providerConfig: T,
    descriptor: ModelDescriptor | undefined,
    reasoningEffort?: ReasoningEffort | null,
): T {
    if (!providerConfig || !providerConfig.baseUrl) return providerConfig;
    if (!reasoningEffort || !descriptor) return providerConfig;
    if (descriptor.providerType !== "openai-proxy") return providerConfig;
    const supported = descriptor.supportedReasoningEfforts ?? [];
    if (!supported.includes(reasoningEffort)) return providerConfig;
    const baseUrl = encodeReasoningEffortInBaseUrl(providerConfig.baseUrl, reasoningEffort);
    if (baseUrl === providerConfig.baseUrl) return providerConfig;
    return { ...providerConfig, baseUrl };
}

// ─── Loader ──────────────────────────────────────────────────────

/**
 * Load a model_providers.json file.
 * Falls back to building a config from env vars for backwards compatibility.
 */
export function loadModelProviders(filePath?: string): ModelProviderRegistry | null {
    const resolvedPath = resolveModelProvidersPath(filePath);
    if (resolvedPath) {
        const raw = fs.readFileSync(resolvedPath, "utf-8");
        return new ModelProviderRegistry(JSON.parse(raw));
    }
    return buildFromEnv();
}

/**
 * OF-S2-7 review OF7-R5: every model id and name a catalog has (its qualified provider:model names and its bare model
 * names), for refusing a package card's model hint that names one. Empty without a catalog.
 */
export function catalogModelNames(registry: ModelProviderRegistry | null | undefined): string[] {
    if (!registry) return [];
    const names = new Set<string>();
    for (const group of registry.getModelsByProvider()) {
        for (const model of group.models) {
            names.add(model.qualifiedName);
            names.add(model.modelName);
        }
    }
    return [...names];
}

/**
 * Load the provider TYPE catalog without requiring credentials in the file.
 * Runtime provider instances carry credentials; management uses this catalog
 * to validate which models an instance of each type may serve.
 */
export function loadModelProviderTypes(filePath?: string): ModelProviderRegistry | null {
    const resolvedPath = resolveModelProvidersPath(filePath);
    if (resolvedPath) {
        const raw = fs.readFileSync(resolvedPath, "utf-8");
        return new ModelProviderRegistry(JSON.parse(raw), { keepUncredentialed: true });
    }
    return buildFromEnv();
}

/**
 * Resolve the model_providers.json path `loadModelProviders` would read:
 * explicit file path > PS_MODEL_PROVIDERS_PATH/MODEL_PROVIDERS_PATH env >
 * auto-discovery. Returns null when no file exists (env-var fallback case).
 */
export function resolveModelProvidersPath(filePath?: string): string | null {
    const envOverridePath = process.env.PS_MODEL_PROVIDERS_PATH || process.env.MODEL_PROVIDERS_PATH;
    const overridePath = filePath || envOverridePath;
    if (overridePath && fs.existsSync(overridePath)) return overridePath;

    const searchPaths = [
        ".model_providers.json",
        path.join(process.cwd(), ".model_providers.json"),
        "/app/.model_providers.json",
        // Legacy fallback
        "model_providers.json",
        path.join(process.cwd(), "model_providers.json"),
        "/app/model_providers.json",
    ];

    // Also walk up from CWD to find repo-root config
    let dir = process.cwd();
    for (let i = 0; i < 5; i++) {
        const parent = path.dirname(dir);
        if (parent === dir) break; // hit filesystem root
        searchPaths.push(path.join(parent, ".model_providers.json"));
        dir = parent;
    }
    for (const p of searchPaths) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

/**
 * Mtime-watched wrapper around `loadModelProviders`: `checkAndReload()`
 * re-reads the config file when its mtime changed since the last load, so a
 * ConfigMap rollout applies without a process restart (the registry used to
 * be loaded exactly once at startup, leaving workers on a stale catalog
 * until the next deploy — the model-catalog staleness behind the silent
 * model-substitution incident). Malformed content never replaces a good
 * registry: parse failures keep the current one and return false.
 */
export function createModelProvidersReloader(filePath?: string): {
    current: ModelProviderRegistry | null;
    types: ModelProviderRegistry | null;
    readonly path: string | null;
    checkAndReload(): boolean;
} {
    const resolved = resolveModelProvidersPath(filePath);
    const statMtime = (): number => {
        if (!resolved) return 0;
        try { return fs.statSync(resolved).mtimeMs; } catch { return 0; }
    };
    let lastMtimeMs = statMtime();
    const initialConfig = resolved
        ? JSON.parse(fs.readFileSync(resolved, "utf-8")) as ModelProvidersFile
        : null;
    const initialCurrent = initialConfig
        ? new ModelProviderRegistry(initialConfig)
        : loadModelProviders(filePath);
    const state = {
        current: initialCurrent,
        types: initialConfig
            ? new ModelProviderRegistry(initialConfig, { keepUncredentialed: true })
            : initialCurrent,
        path: resolved,
        checkAndReload(): boolean {
            if (!resolved) return false;
            const mtimeMs = statMtime();
            if (mtimeMs === 0 || mtimeMs === lastMtimeMs) return false;
            // Record the observed mtime up-front so a persistently broken
            // file doesn't re-parse on every poll tick.
            lastMtimeMs = mtimeMs;
            try {
                const raw = fs.readFileSync(resolved, "utf-8");
                const config = JSON.parse(raw) as ModelProvidersFile;
                state.current = new ModelProviderRegistry(config);
                state.types = new ModelProviderRegistry(config, { keepUncredentialed: true });
                return true;
            } catch {
                return false;
            }
        },
    };
    return state;
}

/** Build a ModelProviderRegistry from legacy env vars. */
function buildFromEnv(): ModelProviderRegistry | null {
    const providers: ModelProviderConfig[] = [];

    if (process.env.LLM_ENDPOINT) {
        const type = (process.env.LLM_PROVIDER_TYPE || "openai") as "openai" | "azure" | "anthropic";
        const modelNames = process.env.LLM_MODELS
            ? process.env.LLM_MODELS.split(",").map(m => m.trim()).filter(Boolean)
            : process.env.COPILOT_MODEL ? [process.env.COPILOT_MODEL] : [];

        if (modelNames.length > 0) {
            providers.push({
                id: `env-${type}`,
                type,
                baseUrl: process.env.LLM_ENDPOINT,
                apiKey: process.env.LLM_API_KEY ? `env:LLM_API_KEY` : undefined,
                ...(type === "azure" && { apiVersion: process.env.LLM_API_VERSION || "2024-10-21" }),
                models: modelNames,
            });
        }
    }

    if (process.env.GITHUB_TOKEN) {
        providers.push({
            id: "github-copilot",
            type: "github",
            githubToken: "env:GITHUB_TOKEN",
            models: ["claude-sonnet-5", "claude-opus-4.6", "claude-sonnet-4.6", "gpt-4o"],
        });
    }

    if (providers.length === 0) return null;
    return new ModelProviderRegistry({ providers });
}

// ─── Helpers ─────────────────────────────────────────────────────

const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Whether a stored value (a session row's, which is plain text) names a reasoning effort. */
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
    return typeof value === "string" && REASONING_EFFORTS.has(value);
}

function normalizeReasoningEfforts(values?: ReasoningEffort[]): ReasoningEffort[] {
    if (!Array.isArray(values)) return [];
    const out: ReasoningEffort[] = [];
    for (const raw of values) {
        const value = String(raw || "").trim().toLowerCase();
        if (!REASONING_EFFORTS.has(value)) continue;
        if (out.includes(value as ReasoningEffort)) continue;
        out.push(value as ReasoningEffort);
    }
    return out;
}

const CONTEXT_TIERS = new Set(["default", "long_context"]);

function normalizeContextTiers(values?: ContextTier[]): ContextTier[] {
    if (!Array.isArray(values)) return [];
    const out: ContextTier[] = [];
    for (const raw of values) {
        const value = String(raw || "").trim().toLowerCase();
        if (!CONTEXT_TIERS.has(value)) continue;
        if (out.includes(value as ContextTier)) continue;
        out.push(value as ContextTier);
    }
    return out;
}

function normalizeContextWindowSizes(
    values: Partial<Record<ContextTier, number>> | undefined,
    supportedTiers: ContextTier[],
): Partial<Record<ContextTier, number>> {
    if (!values || typeof values !== "object") return {};
    const out: Partial<Record<ContextTier, number>> = {};
    for (const tier of supportedTiers) {
        const size = values[tier];
        if (typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
            out[tier] = size;
        }
    }
    return out;
}

export function resolveEnvValue(value?: string): string | undefined {
    if (!value) return undefined;
    if (value.startsWith("env:")) {
        return process.env[value.slice(4)] || undefined;
    }
    return value;
}
