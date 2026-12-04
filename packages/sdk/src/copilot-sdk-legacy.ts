/**
 * Copilot SDK 1.x behind the SDK 2 option shapes.
 *
 * PilotSwarm builds every client and session option in the SDK 2 shape
 * (`@microsoft/copilot-sdk`). While the `copilot.sdk_v2` feature flag rolls
 * SDK 2 out, a session that is not on SDK 2 runs on `@github/copilot-sdk`
 * 1.x; this module translates the SDK 2 options to the flat SDK 1 names, so
 * that session sees exactly the options it saw before the upgrade. Remove
 * this module, and the 1.x packages, when the flag becomes always on.
 */
import {
    CopilotClient as LegacyCopilotClient,
    CopilotRequestHandler as LegacyCopilotRequestHandler,
    RuntimeConnection as LegacyRuntimeConnection,
} from "@github/copilot-sdk";
import type { CopilotClient } from "@microsoft/copilot-sdk";

/** The connection name `byokSessionOptions` gives a session's one BYOK provider. */
const BYOK_PROVIDER_NAME = "pilotswarm";

/**
 * SDK 2's own table of SDK 1 session option names and their nested SDK 2
 * paths (`@microsoft/copilot-sdk` 2.0.3, `generated/options-compatibility`).
 * Read in reverse: the value at each nested path goes back to its flat name.
 */
const SESSION_OPTION_NAMES: ReadonlyArray<readonly [flat: string, nested: string]> = [
    ["tools", "tools.definitions"],
    ["autopilot", "execution.autopilot"],
    ["toolSearch", "tools.search"],
    ["imageGeneration", "tools.imageGeneration"],
    ["enableCitations", "inference.enableCitations"],
    ["allowMultipleToolCalls", "inference.allowMultipleToolCalls"],
    ["enableFileChangeTracking", "filesystem.trackFileChanges"],
    ["commands", "interaction.commands"],
    ["canvases", "canvases.definitions"],
    ["canvasProvider", "canvases.provider"],
    ["allowedModels", "policy.allowedModels"],
    ["reasoningEffort", "inference.reasoningEffort"],
    ["reasoningSummary", "inference.reasoningSummary"],
    ["contextTier", "inference.contextTier"],
    ["largeOutput", "tools.largeOutput"],
    ["availableTools", "tools.availableTools"],
    ["excludedTools", "tools.excludedTools"],
    ["includedBuiltinAgents", "agents.includedBuiltinAgents"],
    ["excludedBuiltinAgents", "agents.excludedBuiltinAgents"],
    ["includedBuiltinSkills", "skills.includedBuiltinSkills"],
    ["defaultAgent", "agents.default"],
    ["enableSessionTelemetry", "github.telemetryEnabled"],
    ["modelCapabilities", "inference.capabilities"],
    ["streaming", "events.streaming"],
    ["askUserVariant", "interaction.askUserVariant"],
    ["memory", "state.memory"],
    ["expAssignments", "experiments.assignments"],
    ["requestCanvasRenderer", "canvases.requestRenderer"],
    ["requestExtensions", "extensions.enabled"],
    ["extensionSdkPath", "extensions.sdkPath"],
    ["includeSubAgentStreamingEvents", "events.includeSubAgentStreamingEvents"],
    ["additionalDirectories", "filesystem.additionalDirectories"],
    ["mcpServers", "mcp.servers"],
    ["githubMcpToolConfig", "github.mcp"],
    ["customAgents", "agents.definitions"],
    ["agent", "agents.selected"],
    ["skillDirectories", "skills.directories"],
    ["pluginDirectories", "plugins.directories"],
    ["instructionDirectories", "instructions.directories"],
    ["refreshCustomInstructions", "instructions.refreshCustomInstructions"],
    ["disabledSkills", "skills.disabledSkills"],
    ["disabledMcpServers", "mcp.disabledServers"],
    ["sandboxConfig", "permissions.sandbox"],
    ["infiniteSessions", "state.infiniteSessions"],
    ["sessionLimits", "execution.limits"],
    ["authClientIdMetadataUrl", "mcp.authClientIdMetadataUrl"],
    ["enableOnDemandInstructionDiscovery", "instructions.onDemandDiscovery"],
    ["gitHubToken", "github.token"],
    ["mcpOAuthTokenStorage", "mcp.oauthTokenStorage"],
    ["skipEmbeddingRetrieval", "state.skipEmbeddingRetrieval"],
    ["organizationCustomInstructions", "instructions.organizationText"],
    ["enableFileHooks", "hooks.enableRepositoryHooks"],
    ["hookDirectories", "hooks.directories"],
    ["enableHostGitOperations", "git.enableHostGitOperations"],
    ["enableSessionStore", "state.enableCrossSessionStore"],
    ["enableSkills", "skills.enabled"],
    ["enableManagedSettings", "github.fetchManagedSettings"],
    ["excludedManagedSettings", "policy.excludedManagedSettings"],
    ["managedSettings", "policy.managedSettings"],
    ["embeddingCacheStorage", "state.embeddingCacheStorage"],
    ["interactiveUser", "github.interactiveUser"],
    ["permissionMode", "permissions.mode"],
    ["extensionInfo", "extensions.identity"],
    ["customAgentsLocalOnly", "agents.localDiscoveryOnly"],
    ["agentDirectories", "agents.directories"],
    ["featureFlags", "experiments.flags"],
    ["enforceManagedModelDefaults", "policy.enforceManagedModelDefaults"],
    ["skipCustomInstructions", "instructions.skipCustomInstructions"],
    ["coauthorEnabled", "git.coauthorEnabled"],
    ["manageScheduleEnabled", "tools.manageScheduleEnabled"],
    ["trustWorkingDirectory", "filesystem.trustWorkingDirectory"],
    ["openCanvases", "canvases.open"],
    ["onPermissionRequest", "permissions.onRequest"],
    ["onUserInputRequest", "interaction.onUserInputRequest"],
    ["onExitPlanModeRequest", "interaction.onExitPlanModeRequest"],
    ["onAutoModeSwitchRequest", "interaction.onAutoModeSwitchRequest"],
    ["autoModeRecovery", "interaction.autoModeRecovery"],
    ["onElicitationRequest", "interaction.onElicitationRequest"],
    ["onShellAuthenticationRequest", "interaction.onShellAuthenticationRequest"],
    ["onEvent", "events.onEvent"],
    ["enableMcpApps", "mcp.enableApps"],
    ["onMcpAuthRequest", "mcp.onAuthRequest"],
    ["enableExperimentalMode", "experiments.enableExperimentalMode"],
    ["gitHubTokenProvider", "github.tokenProvider"],
    ["skillProvider", "skills.provider"],
    ["createSessionFsProvider", "state.createSessionFsProvider"],
];

const FLAT_NAME = new Map(SESSION_OPTION_NAMES.map(([flat, nested]) => [nested, flat]));
/** Every top-level SDK 2 option group; `hooks` and the model routing groups are read separately. */
const OPTION_GROUPS = new Set([...SESSION_OPTION_NAMES.map(([, nested]) => nested.split(".")[0]), "hooks"]);

type Options = Record<string, unknown>;

function isObject(value: unknown): value is Options {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The model routing of `byokSessionOptions` / `capiSessionOptions` as SDK 1
 * took it: one singular `provider`, the catalog model name and its
 * capability overrides. Anything else in `inference.providers` /
 * `inference.models` has no SDK 1 equivalent that PilotSwarm used.
 */
function legacyModelRouting(options: Options): Options {
    const inference = isObject(options.inference) ? options.inference : {};
    const providers = inference.providers;
    const models = inference.models;
    if (providers === undefined && models === undefined) return {};
    if (!Array.isArray(providers) || providers.length !== 1 || !isObject(providers[0])
        || providers[0].name !== BYOK_PROVIDER_NAME || !Array.isArray(models)) {
        throw new Error("Copilot SDK 1 takes one BYOK provider per session (byokSessionOptions).");
    }
    const { name: _name, ...provider } = providers[0];
    const model = models.find(entry => isObject(entry) && entry.provider === BYOK_PROVIDER_NAME && entry.id === options.model);
    if (!isObject(model) || typeof model.wireModel !== "string") {
        throw new Error("Copilot SDK 1 BYOK routing needs the session model registered under its provider.");
    }
    return {
        provider,
        model: model.wireModel,
        ...(model.capabilities !== undefined ? { modelCapabilities: model.capabilities } : {}),
    };
}

/**
 * SDK 2 create or resume options as SDK 1 session config. A resume passes
 * its session id, which SDK 1 config carried as well.
 */
export function toLegacySessionOptions(options: Options, resumedSessionId?: string): Options {
    const legacy: Options = resumedSessionId === undefined ? {} : { sessionId: resumedSessionId };
    const byok = isObject(options.inference) && options.inference.providers !== undefined;
    for (const [key, value] of Object.entries(options)) {
        if (!OPTION_GROUPS.has(key)) {
            legacy[key] = value;
            continue;
        }
        if (value === undefined) continue;
        if (!isObject(value)) throw new TypeError(`Option group '${key}' must be an object`);
        for (const [name, entry] of Object.entries(value)) {
            if (entry === undefined) continue;
            const path = `${key}.${name}`;
            if (key === "hooks" && name === "handlers") {
                legacy.hooks = entry;
            } else if (path === "inference.providers" || path === "inference.models") {
                // Model routing, below.
            } else if (path === "inference.defaultProvider" || path === "github.capi") {
                // The routing defaults of byokSessionOptions (this provider, no
                // Copilot API) and capiSessionOptions (no provider, Copilot
                // API). SDK 1's singular provider implied both.
                const expected = path === "github.capi"
                    ? isObject(entry) && Object.keys(entry).length === 1 && entry.enabled === !byok
                    : entry === (byok ? BYOK_PROVIDER_NAME : null);
                if (!expected) throw new Error(`Copilot SDK 1 has no session option for ${path}.`);
            } else {
                const flat = FLAT_NAME.get(path);
                if (!flat) throw new Error(`Copilot SDK 1 has no session option for ${path}.`);
                legacy[flat] = entry;
            }
        }
    }
    Object.assign(legacy, legacyModelRouting(options));
    return legacy;
}

/** The SDK 2 client options PilotSwarm sets, read as SDK 1 client options. */
export interface LegacyClientOptionsInput {
    mode?: unknown;
    github?: { token?: string; useLoggedInUser?: boolean };
    observability?: { logLevel?: string; telemetry?: unknown; onGetTraceContext?: unknown };
    models?: { onListModels?: unknown; requestHandler?: unknown };
    runtimeProcess?: { env?: Record<string, string | undefined>; workingDirectory?: string; baseDirectory?: string };
    [key: string]: unknown;
}

/** Overrides `sendRequest`; `forward` is the SDK's own pass-through. */
export type LegacyRequestOverride = (
    request: Request,
    context: any,
    forward: (request: Request, context: any) => Promise<Response>,
) => Promise<Response>;

class LegacyRequestHandler extends LegacyCopilotRequestHandler {
    private readonly override: LegacyRequestOverride;

    constructor(override: LegacyRequestOverride) {
        super();
        this.override = override;
    }

    protected override sendRequest(request: Request, context: any): Promise<Response> {
        return this.override(request, context, (next, nextContext) => super.sendRequest(next, nextContext));
    }
}

/**
 * An SDK 1 client that takes SDK 2 session options. Like the SDK 2 path it
 * runs the runtime as a stdio child process: SDK 1's stdio connection spawns
 * its bundled runtime and honors COPILOT_CLI_PATH.
 */
export function createLegacyCopilotClient(options: LegacyClientOptionsInput, requestOverride?: LegacyRequestOverride): CopilotClient {
    const { github, observability, models, runtimeProcess, runtime: _runtime, connection: _connection, ...rest } = options;
    if (models?.requestHandler) throw new Error("Pass the request override, not an SDK 2 request handler, to an SDK 1 client.");
    const client = new LegacyCopilotClient({
        ...(rest as Options),
        ...(github?.token !== undefined ? { gitHubToken: github.token } : {}),
        ...(github?.useLoggedInUser !== undefined ? { useLoggedInUser: github.useLoggedInUser } : {}),
        ...(observability?.logLevel !== undefined ? { logLevel: observability.logLevel } : {}),
        ...(observability?.telemetry !== undefined ? { telemetry: observability.telemetry } : {}),
        ...(observability?.onGetTraceContext !== undefined ? { onGetTraceContext: observability.onGetTraceContext } : {}),
        ...(models?.onListModels !== undefined ? { onListModels: models.onListModels } : {}),
        ...(runtimeProcess?.env !== undefined ? { env: runtimeProcess.env } : {}),
        ...(runtimeProcess?.workingDirectory !== undefined ? { workingDirectory: runtimeProcess.workingDirectory } : {}),
        ...(runtimeProcess?.baseDirectory !== undefined ? { baseDirectory: runtimeProcess.baseDirectory } : {}),
        // Do not let ambient COPILOT_SDK_DEFAULT_CONNECTION opt a multi-tenant
        // worker into the experimental process-global in-process transport.
        connection: LegacyRuntimeConnection.forStdio(),
        ...(requestOverride ? { requestHandler: new LegacyRequestHandler(requestOverride) } : {}),
    } as any);
    return adoptLegacyCopilotClient(client);
}

/**
 * Makes an SDK 1 client take SDK 2 session options: its createSession and
 * resumeSession translate them to SDK 1 names. Changes the client in place;
 * call it once per client.
 */
export function adoptLegacyCopilotClient(client: LegacyCopilotClient): CopilotClient {
    const createSession = client.createSession.bind(client);
    const resumeSession = client.resumeSession.bind(client);
    Object.assign(client, {
        createSession: (config: Options) => createSession(toLegacySessionOptions(config) as any),
        resumeSession: (sessionId: string, config: Options) => resumeSession(sessionId, toLegacySessionOptions(config, sessionId) as any),
    });
    return client as unknown as CopilotClient;
}
