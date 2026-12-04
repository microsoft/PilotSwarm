import { CopilotClient, CopilotRequestHandler, RuntimeConnection } from "@microsoft/copilot-sdk";
import type {
    ChildProcessRuntimeConnection,
    CopilotClientMode,
    CopilotClientOptions,
    CopilotRequestContext,
    CopilotSession,
    ModelCapabilitiesOverride,
    NamedProviderConfig,
    SessionGitHubOptions,
    SessionInferenceOptions,
    SessionToolOptions,
} from "@microsoft/copilot-sdk";
import { createParser } from "eventsource-parser";
import { adoptLegacyCopilotClient, createLegacyCopilotClient, type LegacyClientOptionsInput } from "./copilot-sdk-legacy.js";
import type { CopilotClient as LegacyCopilotClientType } from "@github/copilot-sdk";
import { normalizeToolCatalog, type ToolCatalogCapability } from "./model-providers.js";

type JsonObject = Record<string, any>;
type ToolGroup = { body: JsonObject; name: string; toolNames: Set<string> };
export type ToolCatalogPolicyResolver = (request: Request, context: CopilotRequestContext, model: string) => ToolCatalogCapability | undefined;

/** One-shot inference helpers answer from the prompt alone and must not receive runtime tools. */
export function textOnlyCopilotSessionOptions(): { tools: SessionToolOptions } {
    return { tools: { availableTools: [] } };
}

/**
 * The connection name of a session's BYOK provider. SDK 2 has no singular
 * session `provider`: a session names its connections and model definitions
 * under `inference`. PilotSwarm resolves one provider per session, so one
 * fixed name is enough and keeps the selection id stable across resumes.
 */
export const BYOK_PROVIDER_NAME = "pilotswarm";

/** A provider-local model id must be reversible and cannot contain `/`. */
export function byokModelId(modelName: string): string {
    return `m_${Buffer.from(modelName, "utf8").toString("base64url")}`;
}

// Registered ids back to their catalog names (bounded by the catalog's models).
const byokModelNames = new Map<string, string>();

/**
 * The catalog model name for a model id the runtime reports. SDK 2 reports a
 * registered BYOK model by its canonical selection id, `pilotswarm/<id>`;
 * PilotSwarm records and shows the catalog's own name, as with SDK 1.x.
 * Only ids registered in this process by an SDK 2 session
 * (`byokSessionOptions`, which every SDK 2 create and resume calls) are
 * mapped; anything else, such as an SDK 1 catalog name that starts with
 * `pilotswarm/`, is returned unchanged. With SDK 2 off nothing is registered.
 */
export function catalogModelName(model: string): string {
    const prefix = `${BYOK_PROVIDER_NAME}/`;
    if (!model.startsWith(prefix)) return model;
    return byokModelNames.get(model.slice(prefix.length)) ?? model;
}

/**
 * Session options that route `modelName` through one BYOK provider
 * connection, as the singular SDK 1.x `provider` option did: the model is
 * registered under that connection (`wireModel` keeps the provider's own
 * name), the connection is the default for the bare id, and Copilot API
 * models are disabled so the session never needs GitHub authentication.
 *
 * Credentials and callbacks are not persisted by the runtime, so callers pass
 * these options on every create and resume.
 *
 * `copilotSdk` is the SDK the options are for. Only SDK 2 reports the
 * encoded id, so only SDK 2 registers it for catalogModelName; an SDK 1
 * session (whose client translates the options back) leaves model names as
 * they were before SDK 2.
 */
export function byokSessionOptions(
    provider: Record<string, unknown>,
    modelName: string,
    capabilities?: ModelCapabilitiesOverride,
    copilotSdk: CopilotSdkMajor = 2,
): { model: string; inference: SessionInferenceOptions; github: SessionGitHubOptions } {
    const id = byokModelId(modelName);
    if (copilotSdk === 2) byokModelNames.set(id, modelName);
    return {
        model: id,
        inference: {
            providers: [{ ...provider, name: BYOK_PROVIDER_NAME } as NamedProviderConfig],
            models: [{
                provider: BYOK_PROVIDER_NAME,
                id,
                wireModel: modelName,
                modelId: modelName,
                ...(capabilities ? { capabilities } : {}),
            }],
            defaultProvider: BYOK_PROVIDER_NAME,
        },
        github: { capi: { enabled: false } },
    };
}

/**
 * Session options for a Copilot API (GitHub) model. A session that ran on a
 * BYOK model persists its disabled-CAPI routing and default connection, and
 * resume preserves both when they are omitted, so they are restored
 * explicitly when the session moves to a Copilot model.
 */
export function capiSessionOptions(): { inference: SessionInferenceOptions; github: SessionGitHubOptions } {
    return { inference: { defaultProvider: null }, github: { capi: { enabled: true } } };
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

/**
 * Adapts OpenAI/Azure Chat Completions requests for catalog entries with an
 * explicit typed-dispatch overflow policy. Restore grouped calls before the
 * runtime's permission and tool hooks. Native providers and providers without
 * an opt-in receive no request handler.
 */
export class ByokRequestCompatibility extends CopilotRequestHandler {
    private readonly toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver;

    constructor(toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver) {
        super();
        this.toolCatalog = byokToolCatalog(toolCatalog);
    }

    protected override sendRequest(
        request: Request,
        context: CopilotRequestContext,
    ): Promise<Response> {
        return byokCompatibleRequest(this.toolCatalog, request, context, (next, nextContext) => super.sendRequest(next, nextContext));
    }
}

function byokToolCatalog(toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver): ToolCatalogCapability | ToolCatalogPolicyResolver | undefined {
    return typeof toolCatalog === "function" ? toolCatalog : normalizeToolCatalog(toolCatalog);
}

/** The request adaptation of {@link ByokRequestCompatibility}, shared with the SDK 1 client. */
async function byokCompatibleRequest(
    toolCatalog: ToolCatalogCapability | ToolCatalogPolicyResolver | undefined,
    request: Request,
    context: CopilotRequestContext,
    forward: (request: Request, context: CopilotRequestContext) => Promise<Response>,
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
 * The Copilot SDK major version a client runs: 1 is `@github/copilot-sdk`
 * 1.x, 2 is `@microsoft/copilot-sdk` 2.x. Both are installed while the
 * `copilot.sdk_v2` feature flag rolls SDK 2 out; a session keeps the SDK it
 * was created on (see `SessionManager`).
 */
export type CopilotSdkMajor = 1 | 2;

/**
 * Client options for {@link createCopilotClient}. The runtime connection is
 * not configurable: it is always a spawned stdio child process.
 */
export type PilotSwarmCopilotClientOptions = Omit<CopilotClientOptions, "mode" | "runtime"> & {
    /**
     * Which SDK runs the client. Sessions on an SDK 1 client take the same
     * SDK 2 shaped options; the client translates them.
     */
    copilotSdk: CopilotSdkMajor;
    /** Defaults to `"coding-agent"` on SDK 2, the SDK 1.x default capability set. */
    mode?: CopilotClientMode;
    /**
     * The spawned runtime process. A supplied `env` replaces the inherited
     * environment, so it must carry everything the runtime needs (`PATH`,
     * and `SystemRoot` on Windows); spread `process.env` to inherit.
     */
    runtimeProcess?: ChildProcessRuntimeConnection;
};

const clientSdks = new WeakMap<object, CopilotSdkMajor>();

/** The SDK of a client made by {@link createCopilotClient}; undefined for any other client. */
export function copilotClientSdk(client: object): CopilotSdkMajor | undefined {
    return clientSdks.get(client);
}

/**
 * Adopts an SDK 1 client an embedder built directly: it then takes the SDK 2
 * session options PilotSwarm builds, as a factory client does, and reports
 * SDK 1. Idempotent. The client keeps its own transport and settings; it
 * gets no BYOK request adaptation, as before SDK 2.
 */
export function adoptCopilotSdk1Client(client: LegacyCopilotClientType): CopilotClient {
    if (clientSdks.get(client) === 1) return client as unknown as CopilotClient;
    const adopted = adoptLegacyCopilotClient(client);
    clientSdks.set(adopted, 1);
    return adopted;
}

/** Shared by durable sessions and the short-lived title/distillation clients. */
export function createCopilotClient(
    options: PilotSwarmCopilotClientOptions,
    provider?: unknown,
    toolCatalog?: ToolCatalogCapability | ToolCatalogPolicyResolver,
): CopilotClient {
    if (toolCatalog && !needsByokRequestCompatibility(provider)) {
        throw new Error("toolCatalog requires an OpenAI-compatible Chat Completions provider.");
    }
    const { copilotSdk, ...sdkOptions } = options;
    if (copilotSdk !== 1 && copilotSdk !== 2) throw new Error("createCopilotClient needs copilotSdk 1 or 2.");
    const adaptRequests = Boolean(toolCatalog && needsByokRequestCompatibility(provider));
    if (copilotSdk === 1) {
        const catalog = byokToolCatalog(toolCatalog);
        const legacy = createLegacyCopilotClient(sdkOptions as LegacyClientOptionsInput,
            adaptRequests ? (request, context, forward) => byokCompatibleRequest(catalog, request, context, forward) : undefined);
        clientSdks.set(legacy, 1);
        return legacy;
    }
    const { mode = "coding-agent", runtimeProcess, models, ...rest } = sdkOptions;
    const requestHandler = adaptRequests ? new ByokRequestCompatibility(toolCatalog) : undefined;
    const client = new CopilotClient({
        ...rest,
        mode,
        // SDK 2 hosts the runtime in this process by default. A worker keeps it
        // in a child process: a native crash must not take the worker down,
        // each client needs its own environment (COPILOT_HOME, credentials),
        // and the runtime monitor watches that child (issue 329). An explicit
        // connection also ignores an ambient COPILOT_SDK_DEFAULT_CONNECTION.
        // The SDK spawns its platform package's runtime unless the runtime's
        // environment sets COPILOT_CLI_PATH.
        runtime: RuntimeConnection.forSpawnedStdio(runtimeProcess),
        ...(models || requestHandler ? { models: { ...models, ...(requestHandler ? { requestHandler } : {}) } } : {}),
    });
    clientSdks.set(client, 2);
    return client;
}

// A separate pool slot keeps the shim off native GHCP/Anthropic clients.
// NUL cannot occur in a GitHub token; this namespace cannot collide with one.
export const BYOK_CLIENT_PREFIX = "byok-openai\0";

/** How long `CopilotClient.stop()` may take before the client's local process is forced to stop. */
export const COPILOT_CLIENT_STOP_TIMEOUT_MS = 10_000;

/**
 * @internal Stop a client within `timeoutMs`. When stop() fails or is late,
 * force its local process to stop. Never throws.
 */
export async function stopCopilotClient(
    client: CopilotClient,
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
export async function sendCopilotPrompt(session: CopilotSession, prompt: string, timeoutMs?: number): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
        return await new Promise<string>((resolve, reject) => {
            let text = "";
            session.on("assistant.message", event => { text = event.data.content ?? ""; });
            session.on("session.idle", () => resolve(text.trim()));
            session.on("session.error", event => reject(new Error(event.data?.message || "Auxiliary model session failed")));
            if (timeoutMs !== undefined) {
                timer = setTimeout(() => {
                    timedOut = true;
                    reject(new Error("Auxiliary model operation timed out"));
                }, timeoutMs);
            }
            Promise.resolve(session.send({ prompt })).catch(reject);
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
