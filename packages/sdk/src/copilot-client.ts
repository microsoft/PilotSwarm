import {
    CopilotClient as CopilotClientV1,
    CopilotRequestHandler as CopilotRequestHandlerV1,
    RuntimeConnection as RuntimeConnectionV1,
} from "@github/copilot-sdk";
import type {
    CopilotClientOptions as CopilotClientOptionsV1,
    CopilotRequestContext as CopilotRequestContextV1,
    CopilotSession as CopilotSessionV1,
} from "@github/copilot-sdk";
import {
    CopilotClient as CopilotClientV2,
    CopilotRequestHandler as CopilotRequestHandlerV2,
    RuntimeConnection as RuntimeConnectionV2,
} from "@microsoft/copilot-sdk";
import type {
    CopilotClientOptions as CopilotClientOptionsV2,
    CopilotRequestContext as CopilotRequestContextV2,
    CopilotSession as CopilotSessionV2,
    ModelCapabilitiesOverride,
    NamedProviderConfig,
    ProviderModelConfig,
    SessionGitHubOptions,
    SessionInferenceOptions,
} from "@microsoft/copilot-sdk";
import { createParser } from "eventsource-parser";
import { normalizeToolCatalog, type ToolCatalogCapability } from "./model-providers.js";
import { resolveCopilotSdkVersion, type CopilotSdkVersion } from "./copilot-sdk-version.js";

type JsonObject = Record<string, any>;
type ToolGroup = { body: JsonObject; name: string; toolNames: Set<string> };
export type AnyCopilotClient = CopilotClientV1 | CopilotClientV2;
export type AnyCopilotSession = CopilotSessionV1 | CopilotSessionV2;
export type CopilotRequestContextLike = CopilotRequestContextV1 | CopilotRequestContextV2;
export type ToolCatalogPolicyResolver = (request: Request, context: CopilotRequestContextLike, model: string) => ToolCatalogCapability | undefined;

/** One-shot inference helpers answer from the prompt alone and must not receive runtime tools. */
export function textOnlyCopilotSessionOptions(): { availableTools: string[] };
export function textOnlyCopilotSessionOptions(sdkVersion: "v1"): { availableTools: string[] };
export function textOnlyCopilotSessionOptions(sdkVersion: "v2"): { tools: { availableTools: string[] } };
export function textOnlyCopilotSessionOptions(sdkVersion?: CopilotSdkVersion): { availableTools: string[] } | { tools: { availableTools: string[] } };
export function textOnlyCopilotSessionOptions(sdkVersion: CopilotSdkVersion = "v1"): { availableTools: string[] } | { tools: { availableTools: string[] } } {
    return sdkVersion === "v2" ? { tools: { availableTools: [] } } : { availableTools: [] };
}

/** Sanitize a PilotSwarm provider id into a valid SDK v2 NamedProviderConfig name (must not contain '/'). */
export function sanitizeCopilotProviderName(providerId?: string | null): string {
    const cleaned = String(providerId ?? "").trim().replace(/\/+/g, "_");
    return cleaned || "byok";
}

export interface BuildCopilotSessionModelConfigInput {
    model?: string;
    providerId?: string | null;
    provider?: Record<string, any> | null;
    reasoningEffort?: string | null;
    contextTier?: string | null;
    modelCapabilities?: { supports?: Record<string, boolean>; limits?: Record<string, any> };
    isResume?: boolean;
    /** Optional per-session GitHub token (v2 multi-tenant shared runtime). */
    githubToken?: string | null;
}

export interface BuiltCopilotSessionModelConfig {
    model?: string;
    canonicalModel?: string;
    github: SessionGitHubOptions;
    inference?: SessionInferenceOptions;
}

/**
 * Translate PilotSwarm's resolved model + provider configuration into SDK v2
 * `model`, `github.{ capi, token }`, and `inference.{ providers, models, ... }`.
 *
 * SDK v2 persists `github.capi.enabled` in `events.jsonl`. Explicitly setting
 * `enabled: true` (and `defaultProvider: null` on resume) when routing to a
 * GitHub Copilot model ensures a session that previously ran on BYOK can
 * cleanly switch back to CAPI.
 */
export function buildCopilotV2SessionModelConfig(input: BuildCopilotSessionModelConfigInput): BuiltCopilotSessionModelConfig {
    const effort = input.reasoningEffort ? (input.reasoningEffort as SessionInferenceOptions["reasoningEffort"]) : undefined;
    const tier = input.contextTier ? (input.contextTier as SessionInferenceOptions["contextTier"]) : undefined;
    const caps = input.modelCapabilities as ModelCapabilitiesOverride | undefined;
    const sessionToken = typeof input.githubToken === "string" && input.githubToken ? input.githubToken : undefined;

    if (input.provider && typeof input.provider === "object") {
        const providerName = sanitizeCopilotProviderName(input.providerId);
        const wireModel = input.model || "default";
        const localModelId = wireModel.replace(/\/+/g, "__");
        const canonicalModel = `${providerName}/${localModelId}`;
        const rawProvider = input.provider;
        const namedProvider: NamedProviderConfig = {
            name: providerName,
            ...(rawProvider.type ? { type: rawProvider.type } : {}),
            baseUrl: rawProvider.baseUrl,
            ...(rawProvider.wireApi ? { wireApi: rawProvider.wireApi } : {}),
            ...(rawProvider.transport ? { transport: rawProvider.transport } : {}),
            ...(rawProvider.apiKey !== undefined ? { apiKey: rawProvider.apiKey } : {}),
            ...(rawProvider.apiKeyCommand !== undefined ? { apiKeyCommand: rawProvider.apiKeyCommand } : {}),
            ...(rawProvider.bearerToken !== undefined ? { bearerToken: rawProvider.bearerToken } : {}),
            ...(rawProvider.bearerTokenProvider !== undefined ? { bearerTokenProvider: rawProvider.bearerTokenProvider } : {}),
            ...(rawProvider.azure ? { azure: rawProvider.azure } : {}),
            ...(rawProvider.headers ? { headers: rawProvider.headers } : {}),
        };
        const maxPromptTokens = input.modelCapabilities?.limits?.max_prompt_tokens;
        const maxContextWindowTokens = input.modelCapabilities?.limits?.max_context_window_tokens;
        const maxOutputTokens = input.modelCapabilities?.limits?.max_output_tokens;
        const providerModel: ProviderModelConfig = {
            provider: providerName,
            id: localModelId,
            modelId: wireModel,
            wireModel,
            ...(Number.isFinite(maxPromptTokens) ? { maxPromptTokens: Number(maxPromptTokens) } : {}),
            ...(Number.isFinite(maxContextWindowTokens) ? { maxContextWindowTokens: Number(maxContextWindowTokens) } : {}),
            ...(Number.isFinite(maxOutputTokens) ? { maxOutputTokens: Number(maxOutputTokens) } : {}),
            ...(caps ? { capabilities: caps } : {}),
        };
        return {
            model: canonicalModel,
            canonicalModel,
            github: { capi: { enabled: false }, ...(sessionToken ? { token: sessionToken } : {}) },
            inference: {
                providers: [namedProvider],
                models: [providerModel],
                ...(caps ? { capabilities: caps } : {}),
                ...(effort ? { reasoningEffort: effort } : {}),
                ...(tier ? { contextTier: tier } : {}),
            },
        };
    }

    const inference: SessionInferenceOptions = {
        ...(input.isResume ? { defaultProvider: null } : {}),
        ...(caps ? { capabilities: caps } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(tier ? { contextTier: tier } : {}),
    };
    return {
        ...(input.model ? { model: input.model } : {}),
        github: { capi: { enabled: true }, ...(sessionToken ? { token: sessionToken } : {}) },
        ...(Object.keys(inference).length > 0 ? { inference } : {}),
    };
}

export const buildCopilotSessionModelConfig = buildCopilotV2SessionModelConfig;

/**
 * PilotSwarm's side-effect-free read tools that are safe to mark
 * `idempotent: true` on Copilot SDK v2.
 */
export const READ_ONLY_IDEMPOTENT_TOOL_NAMES: ReadonlySet<string> = new Set([
    "read_facts",
    "facts_search",
    "facts_similar",
    "search_skills",
    "read_artifact",
    "list_artifacts",
    "read_canvas",
    "context_health",
    "list_available_models",
    "list_logical_identities",
    "list_sessions",
    "check_agents",
    "read_agent_events",
    "ps_list_agents",
    "search_capabilities",
    "list_session_capabilities",
    "get_session_workspace",
    "read_workflow",
    "graph_list_namespaces",
    "graph_get_namespace",
    "graph_search_nodes",
    "graph_search_edges",
    "graph_neighbourhood",
]);

export function isReadOnlyIdempotentToolName(name: string): boolean {
    return READ_ONLY_IDEMPOTENT_TOOL_NAMES.has(name)
        || name.startsWith("read_session_")
        || name.startsWith("read_fleet_");
}

const V2_ONLY_TOOL_KEYS = ["idempotent", "exposure", "onlyOverridesBuiltInTool"] as const;

export interface PrepareToolsForSdkVersionOptions {
    /** Tools exposed exclusively to native subagents (stamped `exposure: "explicit"` on v2). */
    subagentOnlyTools?: ReadonlySet<string>;
}

/**
 * Normalize tool declarations for the active Copilot SDK version:
 * - `v1`: strips v2-only fields (`idempotent`, `exposure`, `onlyOverridesBuiltInTool`)
 *   so 1.0.34 never receives unsupported properties while preserving `isTerminal`.
 * - `v2`: preserves explicit v2 properties, stamps `idempotent: true` onto PilotSwarm's
 *   read-only tools, and stamps `exposure: "explicit"` onto `subagentOnlyTools`.
 */
export function prepareToolsForSdkVersion<T extends Record<string, any>>(
    tools: readonly T[],
    sdkVersion: CopilotSdkVersion,
    opts?: PrepareToolsForSdkVersionOptions,
): T[] {
    if (sdkVersion === "v1") {
        return tools.map((tool) => {
            if (!tool || typeof tool !== "object") return tool;
            const hasV2Field = V2_ONLY_TOOL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(tool, key));
            if (!hasV2Field) return tool;
            const cleaned: Record<string, any> = { ...tool };
            const degradeOnlyOverride = cleaned.onlyOverridesBuiltInTool === true
                && cleaned.overridesBuiltInTool === undefined;
            for (const key of V2_ONLY_TOOL_KEYS) delete cleaned[key];
            if (degradeOnlyOverride) cleaned.overridesBuiltInTool = true;
            return cleaned as T;
        });
    }
    const subagentOnly = opts?.subagentOnlyTools;
    return tools.map((tool) => {
        if (!tool || typeof tool !== "object") return tool;
        const shouldIdempotent = tool.idempotent === undefined && typeof tool.name === "string" && isReadOnlyIdempotentToolName(tool.name);
        const shouldExplicit = tool.exposure === undefined && typeof tool.name === "string" && Boolean(subagentOnly?.has(tool.name));
        if (!shouldIdempotent && !shouldExplicit) return tool;
        return {
            ...tool,
            ...(shouldIdempotent ? { idempotent: true } : {}),
            ...(shouldExplicit ? { exposure: "explicit" as const } : {}),
        };
    });
}

/**
 * Select the first model flagged `utility: true` for low-cost background inference
 * (title summaries, distillation). Returns `undefined` when no model is marked.
 */
export function selectUtilityModel<T extends { id?: string; utility?: boolean }>(
    models: readonly T[] | null | undefined,
): T | undefined {
    if (!Array.isArray(models)) return undefined;
    return models.find((model) => model?.utility === true);
}

const SCHEMA_DOCUMENT_KEYS = new Set(["$ref", "$id", "$schema", "$anchor", "$dynamicRef", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor"]);

function isObject(value: unknown): value is JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasSchemaDocumentScope(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(hasSchemaDocumentScope);
    if (!isObject(value)) return false;
    return Object.entries(value).some(([key, child]) => SCHEMA_DOCUMENT_KEYS.has(key) || hasSchemaDocumentScope(child));
}

function groupOverflowTools(body: JsonObject, policy?: ToolCatalogCapability): ToolGroup | undefined {
    if (!policy || typeof body.model !== "string" || !body.model
        || !Array.isArray(body.tools) || body.tools.length <= policy.maxDeclarations) return;
    const maxDeclarations = policy.maxDeclarations;
    const choice = body.tool_choice;
    const forcedName = isObject(choice) && choice.type === "function" && isObject(choice.function)
        && typeof choice.function.name === "string" && Object.keys(choice.function).length === 1
        && Object.keys(choice).every(key => key === "type" || key === "function") ? choice.function.name : undefined;
    if (choice != null && !["auto", "none", "required"].includes(choice) && forcedName === undefined) {
        throw new Error(`The ${maxDeclarations}-tool limit cannot be adapted with a restricted or unsupported tool choice. Select a compatible model or reduce the configured tool catalog.`);
    }
    const candidates = body.tools.filter((tool: unknown) => isObject(tool)
        && tool.type === "function" && isObject(tool.function)
        && typeof tool.function.name === "string" && tool.function.name !== forcedName
        && (tool.function.strict === undefined || tool.function.strict === false)
        && isObject(tool.function.parameters) && tool.function.parameters.type === "object"
        && !hasSchemaDocumentScope(tool.function.parameters)
        && Object.keys(tool).every(key => key === "type" || key === "function")
        && Object.keys(tool.function).every(key => ["name", "description", "parameters", "strict"].includes(key)));
    const required = body.tools.length - maxDeclarations + 1;
    if (candidates.length < required) {
        throw new Error(`The ${maxDeclarations}-tool limit cannot be met without changing strict or unsupported tool schemas. Select a compatible model or reduce the configured tool catalog.`);
    }
    const grouped = candidates.slice(-required);
    const groupedSet = new Set(grouped);
    const toolNames = new Set<string>(grouped.map((tool: JsonObject) => tool.function.name));
    const existingNames = new Set(body.tools.map((tool: JsonObject) => tool?.function?.name ?? tool?.custom?.name));
    let name = "pilotswarm_tool_dispatch";
    let suffix = 0;
    while (existingNames.has(name)) name = `pilotswarm_tool_dispatch_${++suffix}`;
    const dispatcher = {
        type: "function",
        function: {
            name,
            description: "Invoke one of the tools described by this schema. Provide a call object with its tool_name and original arguments. Each alternative describes one available tool.",
            parameters: {
                type: "object",
                properties: {
                    // Completions requires an object root; keep the paired selection union nested.
                    call: {
                        anyOf: grouped.map((tool: JsonObject) => ({
                            type: "object",
                            ...(typeof tool.function.description === "string" ? { description: tool.function.description } : {}),
                            properties: {
                                tool_name: { type: "string", enum: [tool.function.name] },
                                arguments: tool.function.parameters,
                            },
                            required: ["tool_name", "arguments"],
                            additionalProperties: false,
                        })),
                    },
                },
                required: ["call"],
                additionalProperties: false,
            },
        },
    };
    const messages = Array.isArray(body.messages) ? body.messages.map((message: JsonObject) => {
        if (!isObject(message) || message.role !== "assistant" || !Array.isArray(message.tool_calls)) return message;
        return { ...message, tool_calls: message.tool_calls.map((call: JsonObject) => {
            if (!toolNames.has(call.function?.name) || typeof call.function.arguments !== "string") return call;
            let args;
            try { args = JSON.parse(call.function.arguments); } catch { return call; }
            if (!isObject(args)) return call;
            return { ...call, function: { ...call.function, name, arguments: JSON.stringify({ call: { tool_name: call.function.name, arguments: args } }) } };
        }) };
    }) : body.messages;
    return { name, toolNames, body: { ...body, tools: [...body.tools.filter((tool: JsonObject) => !groupedSet.has(tool)), dispatcher], ...(messages ? { messages } : {}) } };
}

function restoreToolCall(call: JsonObject, group: ToolGroup): JsonObject {
    if (call.function?.name !== group.name) return call;
    let args;
    try { args = JSON.parse(call.function.arguments); } catch {
        throw new Error("Tool dispatcher returned invalid JSON; refusing this tool call.");
    }
    const invocation = isObject(args) ? args.call : undefined;
    if (!isObject(args) || Object.keys(args).some(key => key !== "call") || !isObject(invocation)
        || typeof invocation.tool_name !== "string" || !group.toolNames.has(invocation.tool_name)
        || !isObject(invocation.arguments) || Object.keys(invocation).some(key => key !== "tool_name" && key !== "arguments")) {
        throw new Error("Tool dispatcher returned an invalid tool or arguments; refusing this tool call.");
    }
    return { ...call, function: { ...call.function, name: invocation.tool_name, arguments: JSON.stringify(invocation.arguments) } };
}

async function restoreGroupedResponse(response: Response, group: ToolGroup): Promise<Response> {
    if (!response.ok || !response.body) return response;
    const contentType = response.headers.get("content-type") ?? "";
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    if (contentType.includes("application/json")) {
        const body = await response.json() as JsonObject;
        if (isObject(body) && Array.isArray(body.choices)) {
            body.choices = body.choices.map((choice: JsonObject) => Array.isArray(choice.message?.tool_calls)
                ? { ...choice, message: { ...choice.message, tool_calls: choice.message.tool_calls.map((call: JsonObject) => restoreToolCall(call, group)) } }
                : choice);
        }
        return new Response(JSON.stringify(body), { status: response.status, statusText: response.statusText, headers });
    }
    if (!contentType.includes("text/event-stream")) return response;
    const pending = new Map<number, Map<number, JsonObject>>();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let parser: ReturnType<typeof createParser>;
    const stream = new TransformStream<Uint8Array, Uint8Array>({
        start(controller) {
            parser = createParser({ onEvent(event) {
                const emit = (data: string) => controller.enqueue(encoder.encode(
                    `${event.event ? `event: ${event.event}\n` : ""}${event.id !== undefined ? `id: ${event.id}\n` : ""}data: ${data}\n\n`,
                ));
                if (event.data === "[DONE]") {
                    if (pending.size) throw new Error("Provider ended the stream before completing its tool calls.");
                    emit(event.data);
                    return;
                }
                let chunk: JsonObject;
                try { chunk = JSON.parse(event.data); } catch { emit(event.data); return; }
                if (!isObject(chunk) || !Array.isArray(chunk.choices)) { emit(event.data); return; }
                const choices = chunk.choices.map((choice: JsonObject) => {
                    if (!isObject(choice)) return choice;
                    const delta = isObject(choice.delta) ? { ...choice.delta } : {};
                    if (Array.isArray(delta.tool_calls)) {
                        let calls = pending.get(choice.index);
                        if (!calls) { calls = new Map(); pending.set(choice.index, calls); }
                        for (const part of delta.tool_calls) {
                            if (!isObject(part) || !Number.isInteger(part.index) || part.index < 0) throw new Error("Provider returned an invalid streamed tool-call index.");
                            const previous = calls.get(part.index) ?? { index: part.index, function: { name: "", arguments: "" } };
                            calls.set(part.index, { ...previous, ...part, function: {
                                ...previous.function, ...part.function,
                                name: previous.function.name + (part.function?.name ?? ""),
                                arguments: previous.function.arguments + (part.function?.arguments ?? ""),
                            } });
                        }
                        delete delta.tool_calls;
                    }
                    if (choice.finish_reason != null && pending.has(choice.index)) {
                        const calls = [...pending.get(choice.index)!.values()]
                            .sort((left, right) => left.index - right.index)
                            .map(call => restoreToolCall(call, group));
                        const { usage, ...envelope } = chunk;
                        emit(JSON.stringify({ ...envelope, choices: [{ index: choice.index, delta: { tool_calls: calls }, finish_reason: null }] }));
                        pending.delete(choice.index);
                    }
                    return { ...choice, delta };
                });
                emit(JSON.stringify({ ...chunk, choices }));
            } });
        },
        transform(bytes) { parser.feed(decoder.decode(bytes, { stream: true })); },
        flush() {
            parser.feed(decoder.decode());
            parser.reset({ consume: true });
            if (pending.size) throw new Error("Provider closed the stream before completing its tool calls.");
        },
    });
    return new Response(response.body.pipeThrough(stream), { status: response.status, statusText: response.statusText, headers });
}

/** Only OpenAI-compatible Chat Completions clients support typed catalog overflow. */
export function needsByokRequestCompatibility(provider: unknown): boolean {
    if (!provider || typeof provider !== "object") return false;
    const { type, wireApi } = provider as { type?: string; wireApi?: string };
    return (!type || type === "openai" || type === "azure") && (!wireApi || wireApi === "completions");
}

async function runByokRequestCompatibility(
    request: Request,
    context: CopilotRequestContextLike,
    toolCatalog: ToolCatalogCapability | ToolCatalogPolicyResolver | undefined,
    forward: (request: Request, context: CopilotRequestContextLike) => Promise<Response>,
): Promise<Response> {
    let group: ToolGroup | undefined;
    if (request.method === "POST" && /\/chat\/completions\/?$/.test(new URL(request.url).pathname)
        && request.headers.get("content-type")?.includes("application/json")) {
        // Invalid/non-object JSON remains the upstream's responsibility.
        const body = await request.clone().json().catch(() => null) as Record<string, unknown> | null;
        if (isObject(body)) {
            const policy = typeof toolCatalog === "function"
                ? (typeof body.model === "string" ? normalizeToolCatalog(toolCatalog(request, context, body.model)) : undefined)
                : toolCatalog;
            group = groupOverflowTools(body, policy);
            if (group) {
                const headers = new Headers(request.headers);
                headers.delete("content-length");
                request = new Request(request, { headers, body: JSON.stringify(group.body) });
            }
        }
    }
    const response = await forward(request, context);
    return group ? restoreGroupedResponse(response, group) : response;
}

/**
 * Adapts OpenAI/Azure Chat Completions requests for catalog entries with an
 * explicit typed-dispatch overflow policy. Restore grouped calls before the
 * runtime's permission and tool hooks. Native providers and providers without
 * an opt-in receive no request handler.
 */
export class ByokRequestCompatibility extends CopilotRequestHandlerV1 {
    private readonly toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver;

    constructor(toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver) {
        super();
        this.toolCatalog = typeof toolCatalog === "function" ? toolCatalog : normalizeToolCatalog(toolCatalog);
    }

    protected override async sendRequest(
        request: Request,
        context: CopilotRequestContextV1,
    ): Promise<Response> {
        return runByokRequestCompatibility(
            request,
            context,
            this.toolCatalog,
            (req, ctx) => super.sendRequest(req, ctx as CopilotRequestContextV1),
        );
    }
}

/** SDK v2 counterpart of {@link ByokRequestCompatibility} for `@microsoft/copilot-sdk`. */
export class ByokRequestCompatibilityV2 extends CopilotRequestHandlerV2 {
    private readonly toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver;

    constructor(toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver) {
        super();
        this.toolCatalog = typeof toolCatalog === "function" ? toolCatalog : normalizeToolCatalog(toolCatalog);
    }

    protected override async sendRequest(
        request: Request,
        context: CopilotRequestContextV2,
    ): Promise<Response> {
        return runByokRequestCompatibility(
            request,
            context,
            this.toolCatalog,
            (req, ctx) => super.sendRequest(req, ctx as CopilotRequestContextV2),
        );
    }
}

export type CreateCopilotClientOptions = Omit<CopilotClientOptionsV1, "connection" | "requestHandler"> & {
    mode?: CopilotClientOptionsV2["mode"];
    runtime?: CopilotClientOptionsV2["runtime"];
    baseDirectory?: string;
    github?: CopilotClientOptionsV2["github"];
    observability?: CopilotClientOptionsV2["observability"];
    models?: CopilotClientOptionsV2["models"];
    /** Alias for `gitHubToken`. */
    githubToken?: string;
    /** Optional spawned runtime executable override (v1 only; v2 uses COPILOT_CLI_PATH_V2). */
    cliPath?: string;
    /** Optional extra CLI arguments. */
    cliArgs?: string[];
    /** Explicit SDK backend override; defaults to {@link resolveCopilotSdkVersion}. */
    sdkVersion?: CopilotSdkVersion;
};

/** Shared by durable sessions and the short-lived title/distillation clients. */
export function createCopilotClient(
    options: CreateCopilotClientOptions,
    provider?: unknown,
    toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver,
    sdkVersion?: CopilotSdkVersion,
): AnyCopilotClient {
    if (toolCatalog && !needsByokRequestCompatibility(provider)) {
        throw new Error("toolCatalog requires an OpenAI-compatible Chat Completions provider.");
    }
    const effectiveSdkVersion = sdkVersion ?? options.sdkVersion ?? resolveCopilotSdkVersion();
    const needsCompat = Boolean(toolCatalog && needsByokRequestCompatibility(provider));

    if (effectiveSdkVersion === "v2") {
        const {
            sdkVersion: _ignoredSdkVersion,
            mode,
            runtime,
            env,
            cwd,
            workingDirectory,
            useStdio: _ignoredUseStdio,
            baseDirectory,
            githubToken,
            gitHubToken,
            useLoggedInUser,
            logLevel,
            github,
            observability,
            models,
            cliPath: _ignoredV1CliPath,
            cliArgs,
            ...rest
        } = options as CreateCopilotClientOptions & { gitHubToken?: string; cwd?: string; workingDirectory?: string; useStdio?: boolean };
        const spawned = runtime && runtime.kind === "spawned-stdio" ? runtime : undefined;
        const sourceEnv = env ?? spawned?.env ?? process.env;
        const v2Env: Record<string, string | undefined> = { ...sourceEnv };
        const v2CliPath = (v2Env.COPILOT_CLI_PATH_V2 ?? process.env.COPILOT_CLI_PATH_V2)?.trim() || undefined;
        // Isolate v2 from any ambient v1 COPILOT_CLI_PATH unless COPILOT_CLI_PATH_V2 is set.
        delete v2Env.COPILOT_CLI_PATH;
        if (v2CliPath) v2Env.COPILOT_CLI_PATH = v2CliPath;
        const effectiveBaseDir = baseDirectory ?? spawned?.baseDirectory ?? (v2Env.COPILOT_HOME || undefined);
        const effectiveWorkingDir = workingDirectory ?? cwd ?? spawned?.workingDirectory;
        const effectiveToken = githubToken ?? gitHubToken;
        const hasGithub = Boolean(github || effectiveToken !== undefined || useLoggedInUser !== undefined);
        const hasObservability = Boolean(observability || logLevel !== undefined);
        return new CopilotClientV2({
            ...(rest as Record<string, any>),
            mode: mode ?? "coding-agent",
            // Do not let SDK v2's default (or ambient COPILOT_SDK_DEFAULT_CONNECTION)
            // opt a multi-tenant worker into the process-global in-process FFI runtime.
            runtime: RuntimeConnectionV2.forSpawnedStdio({
                ...(spawned ?? {}),
                ...(v2CliPath ? { path: v2CliPath } : {}),
                ...(cliArgs ? { args: cliArgs } : {}),
                ...(effectiveBaseDir !== undefined ? { baseDirectory: effectiveBaseDir } : {}),
                env: v2Env,
                ...(effectiveWorkingDir !== undefined ? { workingDirectory: effectiveWorkingDir } : {}),
            }),
            ...(hasGithub ? {
                github: {
                    ...github,
                    ...(effectiveToken !== undefined ? { token: effectiveToken } : {}),
                    ...(useLoggedInUser !== undefined ? { useLoggedInUser } : {}),
                },
            } : {}),
            ...(hasObservability ? {
                observability: {
                    ...observability,
                    ...(logLevel !== undefined ? { logLevel } : {}),
                },
            } : {}),
            ...(models || needsCompat ? {
                models: {
                    ...models,
                    ...(needsCompat ? { requestHandler: new ByokRequestCompatibilityV2(toolCatalog) } : {}),
                },
            } : {}),
        });
    }

    const {
        sdkVersion: _ignoredSdkVersion,
        mode: _ignoredMode,
        runtime: _ignoredRuntime,
        baseDirectory: _ignoredBaseDir,
        github: _ignoredGithub,
        observability: _ignoredObservability,
        models: _ignoredModels,
        githubToken: v1GithubTokenAlias,
        cliPath: v1CliPath,
        cliArgs: v1CliArgs,
        ...v1Options
    } = options;
    const explicitV1Path = (v1Options.env?.COPILOT_CLI_PATH_V1 ?? process.env.COPILOT_CLI_PATH_V1)?.trim() || undefined;
    const v1Env = explicitV1Path
        ? { ...(v1Options.env ?? process.env), COPILOT_CLI_PATH: explicitV1Path }
        : v1Options.env;
    return new CopilotClientV1({
        ...v1Options,
        ...(v1GithubTokenAlias !== undefined && v1Options.gitHubToken === undefined ? { gitHubToken: v1GithubTokenAlias } : {}),
        ...(v1Env !== undefined ? { env: v1Env } : {}),
        ...(v1CliPath ? { cliPath: v1CliPath } : explicitV1Path ? { cliPath: explicitV1Path } : {}),
        ...(v1CliArgs ? { cliArgs: v1CliArgs } : {}),
        // Do not let ambient COPILOT_SDK_DEFAULT_CONNECTION opt a multi-tenant
        // worker into the experimental process-global in-process transport.
        // Stdio uses the pinned SDK runtime and honors COPILOT_CLI_PATH.
        connection: RuntimeConnectionV1.forStdio(),
        ...(needsCompat ? { requestHandler: new ByokRequestCompatibility(toolCatalog) } : {}),
    } as CopilotClientOptionsV1);
}

// A separate pool slot keeps the shim off native GHCP/Anthropic clients.
// NUL cannot occur in a GitHub token; this namespace cannot collide with one.
export const BYOK_CLIENT_PREFIX = "byok-openai\0";

/** Pool key prefix isolating SDK v2 runtime processes from v1 pools. */
export const COPILOT_V2_CLIENT_PREFIX = "v2:";

/**
 * Environment the Copilot runtime reads, when its process starts, for the
 * integration id it declares to the Copilot API. Set only for a runtime that
 * serves a `github` provider type with `copilotIntegrationId`.
 */
export const COPILOT_INTEGRATION_ID_ENV = "GITHUB_COPILOT_INTEGRATION_ID";

/** The runtime environment part for an integration id; empty without one. */
export function copilotIntegrationEnv(copilotIntegrationId?: string): Record<string, string> {
    return copilotIntegrationId ? { [COPILOT_INTEGRATION_ID_ENV]: copilotIntegrationId } : {};
}

/** True when `value` is a real `@github/copilot-sdk` (v1) client instance. */
export function isCopilotClientV1(value: unknown): boolean {
    return value instanceof CopilotClientV1;
}

/** True when `value` is a real `@microsoft/copilot-sdk` (v2) client instance. */
export function isCopilotClientV2(value: unknown): boolean {
    return value instanceof CopilotClientV2;
}

/** How long `CopilotClient.stop()` may take before the client's local process is forced to stop. */
export const COPILOT_CLIENT_STOP_TIMEOUT_MS = 10_000;

/**
 * @internal Stop a client within `timeoutMs`. When stop() fails or is late,
 * force its local process to stop. Never throws.
 */
export async function stopCopilotClient(
    client: AnyCopilotClient,
    timeoutMs = COPILOT_CLIENT_STOP_TIMEOUT_MS,
    logPrefix = "[PilotSwarm]",
): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const errors = await Promise.race([
            client.stop(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("Copilot shutdown timed out")), timeoutMs);
            }),
        ]);
        if (errors?.length) throw errors[0];
    } catch {
        console.warn(`${logPrefix} Copilot did not shut down cleanly; forcing its local process to stop.`);
        try { await client.forceStop(); }
        catch { console.warn(`${logPrefix} Copilot force-stop failed.`); }
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** How long a timed-out one-shot prompt waits for its abort. */
const PROMPT_ABORT_TIMEOUT_MS = 5_000;

/**
 * @internal Send one prompt and resolve with the last assistant message once
 * the session is idle. Rejects on a session error, a failed send, or when
 * `timeoutMs` passes first; a timed-out turn is aborted (bounded). The
 * caller owns the session and its client.
 */
export async function sendCopilotPrompt(session: AnyCopilotSession, prompt: string, timeoutMs?: number): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
        return await new Promise<string>((resolve, reject) => {
            let text = "";
            (session as any).on("assistant.message", (event: any) => { text = event?.data?.content ?? ""; });
            (session as any).on("session.idle", () => resolve(text.trim()));
            (session as any).on("session.error", (event: any) => reject(new Error(event?.data?.message || "Auxiliary model session failed")));
            if (timeoutMs !== undefined) {
                timer = setTimeout(() => {
                    timedOut = true;
                    reject(new Error("Auxiliary model operation timed out"));
                }, timeoutMs);
            }
            Promise.resolve((session as any).send({ prompt })).catch(reject);
        });
    } finally {
        if (timer) clearTimeout(timer);
        if (timedOut) {
            let abortTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
                Promise.resolve().then(() => session.abort()).catch(() => undefined),
                new Promise<void>(resolve => { abortTimer = setTimeout(resolve, PROMPT_ABORT_TIMEOUT_MS); }),
            ]);
            if (abortTimer) clearTimeout(abortTimer);
        }
    }
}
