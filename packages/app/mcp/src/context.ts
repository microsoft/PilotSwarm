import {
    PilotSwarmClient,
    PilotSwarmManagementClient,
    WebPilotSwarmManagementClient,
    createManagementClient,
    createSessionBlobStore,
    FilesystemArtifactStore,
    createFactStoreForUrl,
    createWebFactStore,
    createGraphStoreForUrl,
    createWebGraphStore,
    isEnhancedFactStore,
    horizonConfigFromEnv,
    workflowScriptsOptionFromEnv,
    workflowStepKindsOptionFromEnv,
    loadModelProviders,
    ModelProviderRegistry,
    loadSkills,
    loadAgentFiles,
    type ArtifactStore,
    type SharedManagementSurface,
    type FactStore,
    type EnhancedFactStore,
    type GraphStore,
    type SerializableAdminContribution,
    type ToolsSandboxCallerPrincipal,
} from "pilotswarm-sdk";
import { sealIdentityRegistry } from "pilotswarm-sdk";
import { ApiClient } from "pilotswarm-sdk/api";
import { createApiCredential } from "./auth.js";
import { currentPersonalCaller, mcpPersonalMode } from "./personal.js";

type AgentConfig = ReturnType<typeof loadAgentFiles>[number];

/**
 * The web-mode handles, present or absent TOGETHER.
 *
 * `api` and `web` are the same deployment connection seen two ways, so a
 * context can never hold one without the other. Expressing that as a union
 * rather than two independent nullable fields means `if (ctx.api)` narrows
 * `ctx.web` to non-null for free — no `!` assertions — and a future edit that
 * sets one without the other stops compiling instead of crashing at runtime.
 */
type WebHandles =
    | {
        /**
         * Web API client. Backs the fact/graph stores and binary artifact
         * streaming; operation calls go through `web.ops` instead.
         */
        api: ApiClient;
        /**
         * The honestly-typed web client — the same instance as `mgmt`.
         * Carries `web.ops`, the generated wire-shaped method per
         * protocol-table operation, which is how tools reach operations the
         * ergonomic surface does not wrap.
         */
        web: WebPilotSwarmManagementClient;
    }
    | { api: null; web: null };

export type ServerContext = ServerContextBase & WebHandles;

interface ServerContextBase {
    client: PilotSwarmClient;
    /**
     * The management surface shared by both modes — every method works (or
     * refuses with a typed WEB_MODE_UNSUPPORTED error) whichever mode this
     * process runs in. No casts anywhere on this path.
     */
    mgmt: SharedManagementSurface;
    facts: FactStore;
    /**
     * The same store as `facts`, narrowed once at boot via
     * `isEnhancedFactStore` — null when the provider has no search/embedder
     * surface. Enhanced tools register iff non-null (per-boot gate, never
     * sniffed per call).
     */
    enhancedFacts: EnhancedFactStore | null;
    /**
     * Optional graph store — a SEPARATE injection (enhancedfactstore 07 D2),
     * never derived from the fact store. Web mode: capability-probed via
     * `createWebGraphStore`. Direct mode: constructed from HORIZON_* env.
     * Graph tools register iff non-null.
     */
    graph: GraphStore | null;
    /**
     * Whether this process's credential carries the deployment's admin role.
     * Web mode: `role === "admin" || role === "anonymous"` from /auth/me
     * (mirrors the server's isAdminAuth). Direct mode: always true — a
     * process holding DATABASE_URL is definitionally privileged.
     * [admin]-tagged tools register iff true.
     */
    admin: boolean;
    /** Agent-package management tool tier ("off" | "read" | "full"). */
    agentMgmt: "off" | "read" | "full";
    /**
     * Workflow: register update_workflow, a person's workflow command. True for every server; false only for one
     * created with `workflowCommands: null` (a test).
     */
    workflowCommands?: boolean;
    /**
     * Workflow test mode (spec 16): whether update_workflow names the test operations. Absent: this process's flag
     * PILOTSWARM_WORKFLOW_TEST_MODE, off unless it is exactly `on`. A command is decided again where it runs.
     */
    workflowTestMode?: boolean;
    /**
     * The session this MCP server acts for, when it was started for one (PILOTSWARM_ORIGINATING_SESSION_ID): passed on
     * with every person's workflow command, so a definition operation from a session inside a Workflow is refused
     * (review SF-2). Absent: a command passes on only the session its caller names.
     */
    originatingSessionId?: string;
    /**
     * Workflow capability advert captured from /api/v1/bootstrap in web mode (proposed; owner to confirm),
     * used to detect older portals that predate skills/validate/card routes.
     */
    workflowsAdvert?: Record<string, unknown> | null;
    /**
     * The caller's normalized role (`admin` | `user` | `anonymous` | null),
     * and the deployment's ownership/visibility posture. Web mode reads these
     * from /auth/me and /bootstrap; direct mode is privileged (`admin`) with
     * enforcement off. Surfaced by get_capabilities so an agent can explain a
     * refusal instead of retrying blindly.
     */
    role: string | null;
    authz: { ownershipEnforced: boolean; defaultVisibility: string; systemVisibility: string; adminScope?: string; policyVersion?: number };
    /** True when running over the Web API (`--api-url`); false in direct mode. */
    webMode: boolean;
    /**
     * REQ16 section M: the verified caller whose own owner-bound sessions this server may reach, or null (MCP's owner-bound
     * restriction stays). Set only for a personal `pilotswarm auth login` in Web API mode over stdio, confirmed by the
     * portal's /auth/me personSignedIn (mcpPersonalMode).
     */
    personalCaller?: { provider: string; subject: string } | null;
    /**
     * START-ID SEC-3: this process runs a personal `pilotswarm auth login` in Web API mode over stdio (the connection is
     * meant to be one person's), whether or not its pinned account is confirmed now. A personal connection without a
     * confirmed caller is refused on create with the missing-login refusal; it never falls back to nonpersonal.
     */
    personalConnection?: boolean;
    /** Finding 1: the account /auth/me confirmed (oid.tid); the lift holds only while the credential is on it. */
    personalAccountKey?: string | null;
    /** Finding 1: the personal credential's current account, read on every request (currentPersonalCaller). */
    credentialAccountKey?: (() => Promise<string | null>) | null;
    models: ModelProviderRegistry | null;
    skills: Array<{ name: string; description: string; prompt: string }>;
    /**
     * Agent definitions visible to this MCP server. Web mode: the
     * deployment's creatable-agent catalog (`GET /api/v1/agents`) — the
     * authoritative set `createSessionForAgent` will accept. Direct mode:
     * loaded from `<pluginDir>/agents/*.agent.md` for each configured plugin
     * dir (may diverge from any particular worker's catalog).
     */
    registeredAgents: AgentConfig[];
    /**
     * Set of agentIds for sessions where `isSystem === true`, derived from
     * `mgmt.listSessions()` at startup. Used by resource registrations and
     * subscription filters that need to enumerate system agents without
     * hardcoding their names.
     */
    systemAgentIds: Set<string>;
    /**
     * Trusted startup-registered host AdminContributions discovered at boot
     * (admin sessions only; empty when no host contribution is registered).
     */
    adminContributions?: readonly SerializableAdminContribution[];
    /** Optional explicit direct-mode caller principal for ToolsSandbox operations (tests/direct mode). */
    toolsSandboxCaller?: ToolsSandboxCallerPrincipal;
    /**
     * Re-query the management API to refresh `systemAgentIds`. Tool/resource
     * handlers may call this when they suspect the list has drifted (e.g. a
     * new system agent was registered after server startup). Cheap to call —
     * shares the same listSessions() call already used elsewhere.
     */
    refreshSystemAgentIds(): Promise<void>;
}

export interface CreateContextOptions {
    /** Direct database URL (internal/trusted placement). Mutually exclusive with apiUrl. */
    store?: string;
    /** Web API base URL (supported remote mode). Mutually exclusive with store. */
    apiUrl?: string;
    modelProvidersPath?: string;
    pluginDirs?: string[];
    /**
     * Agent-package management surface (docs/proposals/agent-packages.md):
     * "off" registers nothing, "read" only listing/inspection, "full" (the
     * default) adds publish/sync/scope/pin/delete.
     */
    agentMgmt?: "off" | "read" | "full";
    /**
     * Workflow: a person's workflow commands. Unset (every deployment): update_workflow is registered, and in direct mode
     * the management client takes them on the full engine (its default); in web mode the deployment takes them. `null`: no
     * update_workflow, and in direct mode no person's commands (a test).
     */
    workflowCommands?: { testMode?: boolean } | null;
    /** The MCP transport this context serves ("stdio" when omitted). */
    transport?: string;
    /** Tests only: the Web API credential instead of createApiCredential(apiUrl). */
    apiCredential?: { getAccessToken: (() => Promise<string | null>) | null; personalLogin: boolean; accountKey?: () => Promise<string | null> };
}

/** The session an MCP server acts for (PILOTSWARM_ORIGINATING_SESSION_ID, trimmed), or null when it was not started for one. */
export function originatingSessionIdFromEnv(env: Record<string, string | undefined> = process.env): string | null {
    const value = typeof env.PILOTSWARM_ORIGINATING_SESSION_ID === "string" ? env.PILOTSWARM_ORIGINATING_SESSION_ID.trim() : "";
    return value && value.length <= 256 ? value : null;
}

/**
 * Direct-mode artifact store builder, mirroring NodeSdkTransport.createArtifactStore():
 * uses Azure Blob Storage when configured (failing fast on broken blob config) and falls back
 * to FilesystemArtifactStore(ARTIFACT_DIR) otherwise so package Workflows work in direct mode.
 */
export function createDirectArtifactStore(env: Record<string, string | undefined> = process.env): ArtifactStore {
    const sessionStateDir = (env.SESSION_STATE_DIR || "").trim() || undefined;
    const artifactDir = (env.ARTIFACT_DIR || "").trim() || undefined;
    try {
        const blobStore = createSessionBlobStore(env, { sessionStateDir });
        if (blobStore) return blobStore;
    } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
            `Azure Blob Storage is configured but cannot be initialized (reason: ${reason}). `
            + "Either fix the configuration or unset AZURE_STORAGE_CONNECTION_STRING / PILOTSWARM_BLOB_USE_MANAGED_IDENTITY / PILOTSWARM_USE_MANAGED_IDENTITY / AZURE_STORAGE_ACCOUNT_URL to fall back to the local filesystem artifact store.",
        );
    }
    return new FilesystemArtifactStore(artifactDir);
}

export async function createContext(opts: CreateContextOptions): Promise<ServerContext> {
    // The identity registry is sealed before any client, MCP server or request: a later registration throws.
    sealIdentityRegistry();
    let client: PilotSwarmClient;
    let mgmt: SharedManagementSurface;
    // One value, so the api/web pair can only ever be set together.
    let handles: WebHandles = { api: null, web: null };
    let facts: FactStore;
    let graph: GraphStore | null = null;
    let admin = false;
    let ctxRole: string | null = null;
    let ctxAuthz = { ownershipEnforced: false, defaultVisibility: "private", systemVisibility: "read", adminScope: "unrestricted", policyVersion: 0 };
    let workflowsAdvert: Record<string, unknown> | null = null;
    let webAgents: AgentConfig[] | null = null;
    let personalCaller: { provider: string; subject: string } | null = null;
    let personalConnection = false;
    let personalAccountKey: string | null = null;
    let credentialAccountKey: (() => Promise<string | null>) | null = null;

    if (opts.apiUrl) {
        // Web API mode (supported): no database credentials in this process.
        const credential = opts.apiCredential ?? await createApiCredential(opts.apiUrl);
        const getAccessToken = credential.getAccessToken ?? undefined;
        // REQ16 section M: anything but a personal login over stdio asks the portal to treat it as no person.
        const { nonPersonal: staticOrShared } = mcpPersonalMode({ webMode: true, personalLogin: credential.personalLogin, transport: opts.transport, me: null });
        personalConnection = !staticOrShared;
        // Finding 1: a personal connection binds every request to the confirmed account. While the credential is not
        // on it (before confirmation, after a change, or on any error) the request carries the downgrade, so the
        // portal itself treats it as no person.
        const personalState: Parameters<typeof currentPersonalCaller>[0] = {};
        const nonPersonal = staticOrShared ? true : async () => !(await currentPersonalCaller(personalState));
        client = new PilotSwarmClient({ apiUrl: opts.apiUrl, getAccessToken, nonPersonal } as any);
        await client.start();
        // ONE connection and token pipeline for the whole process: the
        // management client, the fact/graph stores, and ctx.api all share
        // this ApiClient.
        const api = new ApiClient({ apiUrl: opts.apiUrl, getAccessToken, nonPersonal });
        const web = createManagementClient({ apiUrl: opts.apiUrl, getAccessToken, api });
        handles = { api, web };
        await web.start();
        mgmt = web;
        facts = await createWebFactStore(api);

        // Graph: capability-probed against the deployment (null ⇒ no graph
        // tools). A transient probe failure disables graph rather than
        // failing boot — same posture as the worker's graph init.
        try {
            graph = await createWebGraphStore(api);
        } catch {
            graph = null;
        }

        // Admin role: mirrors the server's isAdminAuth (router.js) — the
        // admin role, or "anonymous" on a no-auth deployment (binary
        // admission = full access).
        try {
            // The confirmation probe itself never carries the downgrade (it asks the portal who this token is).
            const me: any = staticOrShared ? await api.getAuthContext() : await new ApiClient({ apiUrl: opts.apiUrl, getAccessToken }).getAuthContext();
            const role = me?.authorization?.role;
            admin = role === "admin" || role === "anonymous";
            ctxRole = typeof role === "string" ? role : null;
            // Finding 1: confirm the credential's pinned account itself; every request checks it is still that account.
            let accountKey: string | null = null;
            try { accountKey = credential.personalLogin && credential.accountKey ? await credential.accountKey() : null; } catch { accountKey = null; }
            personalCaller = mcpPersonalMode({ webMode: true, personalLogin: credential.personalLogin, transport: opts.transport, accountKey, me }).personalCaller;
            personalAccountKey = personalCaller ? accountKey : null;
            credentialAccountKey = personalCaller && credential.accountKey ? credential.accountKey : null;
            Object.assign(personalState, { personalCaller, personalAccountKey, credentialAccountKey });
        } catch {
            admin = false;
        }

        // Ownership/visibility posture from /bootstrap (security model).
        try {
            const boot: any = await api.getBootstrap();
            if (boot?.authz && typeof boot.authz === "object") {
                ctxAuthz = {
                    ownershipEnforced: Boolean(boot.authz.ownershipEnforced),
                    defaultVisibility: String(boot.authz.defaultVisibility || "private"),
                    systemVisibility: String(boot.authz.systemVisibility || "read"),
                    adminScope: String(boot.authz.adminScope || "unrestricted"),
                    policyVersion: Number(boot.authz.policyVersion) || 0,
                };
            }
            if (boot?.workflows && typeof boot.workflows === "object" && !Array.isArray(boot.workflows)) {
                workflowsAdvert = boot.workflows as Record<string, unknown>;
            }
        } catch {
            // leave defaults
        }

        // Registered agents: the deployment's creatable-agent catalog is the
        // truth in web mode — local plugin dirs may diverge from what
        // createSessionForAgent will accept.
        try {
            const creatable: any[] = await web.ops.listCreatableAgents();
            if (Array.isArray(creatable)) {
                webAgents = creatable.map((a: any) => ({
                    name: a.name ?? a.id,
                    title: a.title ?? null,
                    description: a.description ?? null,
                    system: Boolean(a.system),
                    parent: a.parent ?? null,
                })) as AgentConfig[];
            }
        } catch {
            webAgents = null; // fall back to plugin dirs below
        }
    } else if (opts.store) {
        // Direct mode (internal/testing): straight to the datastore. A
        // process holding DATABASE_URL is definitionally privileged.
        admin = true;
        ctxRole = "admin";
        // Build artifactStore before starting client so a broken blob config fails fast without leaking a started client.
        const artifactStore = createDirectArtifactStore(process.env);
        const blobEnabled = Boolean(process.env.AZURE_STORAGE_ACCOUNT_URL || process.env.AZURE_STORAGE_CONNECTION_STRING);
        client = new PilotSwarmClient({ store: opts.store });
        await client.start();
        mgmt = new PilotSwarmManagementClient({
            store: opts.store,
            blobEnabled,
            artifactStore,
            ...(opts.workflowCommands !== undefined ? { workflowCommands: opts.workflowCommands } : {}),
            ...workflowScriptsOptionFromEnv(),
            ...workflowStepKindsOptionFromEnv(),
        });
        await mgmt.start();

        // Enhanced facts + graph provisioning from HORIZON_* env — the same
        // mapping the worker uses, so an MCP server co-located with workers
        // sees the same providers.
        const horizon = horizonConfigFromEnv();
        if (horizon.enhancedFactsDatabaseUrl) {
            facts = await createFactStoreForUrl(horizon.enhancedFactsDatabaseUrl, horizon.enhancedFactsSchema, {
                provider: "horizon",
                embedding: horizon.horizonEmbed,
            });
        } else {
            facts = await createFactStoreForUrl(opts.store);
        }
        await facts.initialize();

        if (horizon.graphDatabaseUrl) {
            try {
                const g = await createGraphStoreForUrl(horizon.graphDatabaseUrl, horizon.graphSchema, {
                    registrySchema: horizon.graphRegistrySchema,
                    namespaceCacheTtlMs: horizon.graphNamespaceCacheTtlMs,
                });
                if (g) {
                    await g.initialize();
                    graph = g;
                }
            } catch {
                graph = null; // graph disabled; facts unaffected
            }
        }
    } else {
        throw new Error("createContext requires either apiUrl (web mode) or store (direct mode).");
    }

    // Narrow ONCE at boot; enhanced tools register iff non-null.
    const enhancedFacts = isEnhancedFactStore(facts) ? facts : null;

    // Local model-provider registry is a DIRECT-mode concern — in web mode
    // the deployment serves the model list, and auto-discovering a local
    // .model_providers.json (cwd) can crash boot on a file that is valid for
    // the deployment but not for this machine's env. Load it in web mode only
    // when the caller explicitly passed --model-providers.
    const models = opts.apiUrl && !opts.modelProvidersPath
        ? null
        : (loadModelProviders(opts.modelProvidersPath ?? undefined) ?? null);

    let skills: Array<{ name: string; description: string; prompt: string }> = [];
    if (opts.pluginDirs) {
        for (const dir of opts.pluginDirs) {
            try {
                const loaded = await loadSkills(dir + "/skills");
                skills.push(...loaded.map(s => ({ name: s.name, description: s.description, prompt: s.prompt })));
            } catch {
                // Directory may not have skills — skip
            }
        }
    }

    let registeredAgents: AgentConfig[] = webAgents ?? [];
    if (!webAgents && opts.pluginDirs) {
        // Mirror the worker's loading semantics: name-keyed, last-write-wins
        // (see packages/sdk/src/worker.ts ~line 720). Keying on `id ?? name`
        // would let the MCP catalog diverge from any specific worker's
        // runtime when two plugin dirs share a name but differ on id.
        const byName = new Map<string, AgentConfig>();
        for (const dir of opts.pluginDirs) {
            try {
                const loaded = loadAgentFiles(dir + "/agents");
                for (const agent of loaded) {
                    if (!agent.name) continue;
                    byName.set(agent.name, agent);
                }
            } catch {
                // Directory may not have agents — skip
            }
        }
        registeredAgents = Array.from(byName.values());
    }

    const systemAgentIds = new Set<string>();
    async function refreshSystemAgentIds() {
        try {
            const sessions = await mgmt.listSessions();
            systemAgentIds.clear();
            for (const s of sessions as any[]) {
                if (s?.isSystem && typeof s.agentId === "string" && s.agentId.length > 0) {
                    systemAgentIds.add(s.agentId);
                }
            }
        } catch {
            // Best-effort — leave existing set untouched if mgmt is transiently unavailable.
        }
    }
    await refreshSystemAgentIds();

    let adminContributions: readonly SerializableAdminContribution[] = [];
    if (admin) {
        try {
            if (handles.web) {
                const listed = await handles.web.listAdminContributions();
                if (Array.isArray(listed?.contributions)) {
                    adminContributions = listed.contributions;
                }
            } else {
                const reg = (mgmt as any).getAdminContributionRegistry?.();
                if (reg && typeof reg.listSerializable === "function") {
                    adminContributions = reg.listSerializable();
                }
            }
        } catch {
            adminContributions = [];
        }
    }

    return {
        client,
        mgmt,
        // Spread as a pair — api and web cannot drift apart.
        ...handles,
        facts,
        enhancedFacts,
        graph,
        admin,
        adminContributions,
        // A typo in a RESTRICTION flag must not resolve to the most permissive
        // tier. Only the three documented values are accepted.
        agentMgmt: ((): "off" | "read" | "full" => {
            const raw = opts.agentMgmt ?? "full";
            if (raw !== "off" && raw !== "read" && raw !== "full") {
                throw new Error(`--agent-mgmt must be one of off | read | full (got "${String(raw)}")`);
            }
            return raw;
        })(),
        role: ctxRole,
        authz: ctxAuthz,
        workflowCommands: opts.workflowCommands !== null,
        ...(workflowsAdvert ? { workflowsAdvert } : {}),
        // The session this server acts for, when it was started for one (review SF-2).
        ...(originatingSessionIdFromEnv() ? { originatingSessionId: originatingSessionIdFromEnv()! } : {}),
        webMode: Boolean(opts.apiUrl),
        personalCaller,
        personalConnection,
        personalAccountKey,
        credentialAccountKey,
        models,
        skills,
        registeredAgents,
        systemAgentIds,
        refreshSystemAgentIds,
    };
}
