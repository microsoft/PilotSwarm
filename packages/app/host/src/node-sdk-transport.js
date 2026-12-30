import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
    FilesystemArtifactStore,
    loadAgentFiles,
    runAsMeCopyKey,
    runAsMeWorkerFence,
    PilotSwarmClient,
    PilotSwarmManagementClient,
    createSessionBlobStore,
    horizonConfigFromEnv,
    LOCAL_DEFAULT_USER_PRINCIPAL,
    IMAGE_ATTACHMENT_CONTENT_TYPES,
    ATTACHMENT_MAX_BYTES,
    ATTACHMENTS_MAX_COUNT,
    ATTACHMENTS_MAX_TOTAL_BYTES,
    listBundledAgentNames,
    listDeploymentMcpServerNames,
    normalizeAgentName,
    workspaceFilesConfigFromEnv,
    canvasCommandsConfigFromEnv,
    workflowScriptsOptionFromEnv,
    workflowStepKindsOptionFromEnv,
    isRetiredSessionOrchestrationVersion,
    retiredSessionOrchestrationError,
    checkSessionInteraction,
    canvasScriptIdentityIds,
    DEFAULT_IDENTITY_MODE,
} from "pilotswarm-sdk";
import { startEmbeddedWorkers, stopEmbeddedWorkers } from "./embedded-workers.js";
import { createHostWebhookRuntime, readWebhookIngressConfig } from "./webhook-host.js";
import { getPluginDirsFromEnv } from "./plugin-config.js";
import { guessArtifactContentType as guessSharedArtifactContentType } from "pilotswarm/ui-core";
import { artifactUri, isOwnerOnlyArtifact, isReservedCanvasArtifact } from "pilotswarm-sdk/api";

const EXPORTS_DIR = path.resolve(
    expandUserPath(process.env.PILOTSWARM_EXPORT_DIR || path.join(os.homedir(), "pilotswarm-exports")),
);
fs.mkdirSync(EXPORTS_DIR, { recursive: true });
const K8S_SERVICE_ACCOUNT_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
const CLI_SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PACKAGE_ROOT = path.resolve(CLI_SRC_DIR, "..");
const PACKAGE_PARENT_DIR = path.resolve(CLI_PACKAGE_ROOT, "..");

function fileExists(filePath) {
    try {
        return fs.existsSync(filePath);
    } catch {
        return false;
    }
}

function getInClusterK8sPaths() {
    const baseDir = process.env.PILOTSWARM_K8S_SERVICE_ACCOUNT_DIR || K8S_SERVICE_ACCOUNT_DIR;
    return {
        tokenPath: process.env.PILOTSWARM_K8S_TOKEN_PATH || path.join(baseDir, "token"),
        caPath: process.env.PILOTSWARM_K8S_CA_PATH || path.join(baseDir, "ca.crt"),
        namespacePath: process.env.PILOTSWARM_K8S_NAMESPACE_PATH || path.join(baseDir, "namespace"),
    };
}

function readOptionalTextFile(filePath) {
    try {
        return fs.readFileSync(filePath, "utf8").trim();
    } catch {
        return "";
    }
}

function hasInClusterK8sAccess() {
    const { tokenPath, caPath } = getInClusterK8sPaths();
    return Boolean(process.env.KUBERNETES_SERVICE_HOST)
        && fileExists(tokenPath)
        && fileExists(caPath);
}

function getInClusterK8sConfig() {
    if (!hasInClusterK8sAccess()) return null;

    const { tokenPath, caPath, namespacePath } = getInClusterK8sPaths();
    return {
        host: String(process.env.KUBERNETES_SERVICE_HOST || "").trim(),
        port: Number(process.env.KUBERNETES_SERVICE_PORT || 443) || 443,
        token: readOptionalTextFile(tokenPath),
        ca: fs.readFileSync(caPath),
        namespace: String(process.env.K8S_NAMESPACE || "").trim() || readOptionalTextFile(namespacePath) || "default",
    };
}

function hasExplicitKubectlConfig() {
    return Boolean((process.env.K8S_CONTEXT || "").trim() || (process.env.KUBECONFIG || "").trim());
}

function isKubectlAvailable() {
    const result = spawnSync("kubectl", ["version", "--client=true"], { stdio: "ignore" });
    return !result.error;
}

function stripAnsi(value) {
    return String(value || "").replace(/\x1b\[[0-9;]*m/g, "");
}

function trimLogText(value, maxLength = 2_000) {
    const text = String(value || "");
    return text.length > maxLength
        ? `${text.slice(0, maxLength - 1)}…`
        : text;
}

function extractPrettyLogMessage(rawLine) {
    const source = trimLogText(stripAnsi(rawLine)).trim();
    if (!source) return "";

    let message = source
        .replace(/^\d{4}-\d{2}-\d{2}T\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+\S+:\s*/i, "")
        .replace(/^(TRACE|DEBUG|INFO|WARN|ERROR)\s+/i, "")
        .replace(/^\[v[^\]]+\]\s*/i, "")
        .trim();

    const metadataMarkers = [
        " instance_id=",
        " orchestration_id=",
        " execution_id=",
        " orchestration_name=",
        " orchestration_version=",
        " activity_name=",
        " activity_id=",
        " worker_id=",
        " filter=",
        " options=",
        " instances_deleted=",
        " executions_deleted=",
        " events_deleted=",
        " queue_messages_deleted=",
        " instances_processed=",
        " instance=",
    ];

    let cutIndex = -1;
    for (const marker of metadataMarkers) {
        const nextIndex = message.indexOf(marker);
        if (nextIndex <= 0) continue;
        if (cutIndex === -1 || nextIndex < cutIndex) {
            cutIndex = nextIndex;
        }
    }

    if (cutIndex > 0) {
        message = message.slice(0, cutIndex).trim();
    }

    return message || source;
}

function normalizeLogLevel(line) {
    const match = stripAnsi(line).match(/\b(ERROR|WARN|INFO|DEBUG|TRACE)\b/i);
    return match ? match[1].toLowerCase() : "info";
}

function extractLogTime(line) {
    const plain = stripAnsi(line);
    const hhmmss = plain.match(/\b(\d{2}:\d{2}:\d{2})(?:\.\d+)?\b/);
    if (hhmmss) return hhmmss[1];

    const iso = plain.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)\b/);
    if (iso) {
        const parsed = new Date(iso[1]);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed.toLocaleTimeString("en-US", {
                hour12: false,
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
            });
        }
    }

    return new Date().toLocaleTimeString("en-US", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });
}

function buildLogEntry(line, counter) {
    const prefixMatch = line.match(/^\[pod\/([^/\]]+)/);
    const podName = prefixMatch ? prefixMatch[1] : "unknown";
    const rawLine = trimLogText(stripAnsi(line.replace(/^\[pod\/[^\]]+\]\s*/, "")).trim());
    const orchMatch = rawLine.match(/\b(?:instance_id|orchestration_id|orch)=(session-[^\s,]+)/i)
        || rawLine.match(/\b(session-[0-9a-f-]{8,})\b/i);
    const parsedOrchId = orchMatch ? orchMatch[1] : null;
    const sessionIdMatch = rawLine.match(/\b(?:sessionId|session|durableSessionId)=([0-9a-f-]{8,})\b/i);
    const sessionId = sessionIdMatch
        ? sessionIdMatch[1]
        : (parsedOrchId && parsedOrchId.startsWith("session-") ? parsedOrchId.slice("session-".length) : null);
    const orchId = parsedOrchId || (sessionId ? `session-${sessionId}` : null);
    const category = rawLine.includes("duroxide::activity")
            ? "activity"
            : rawLine.includes("duroxide::orchestration") || rawLine.includes("::orchestration")
                ? "orchestration"
            : "log";

    return {
        id: `log:${Date.now()}:${counter}`,
        time: extractLogTime(rawLine),
        podName,
        level: normalizeLogLevel(rawLine),
        orchId,
        sessionId,
        category,
        rawLine,
        message: extractPrettyLogMessage(rawLine),
        prettyMessage: extractPrettyLogMessage(rawLine),
    };
}

function buildSyntheticLogEntry({ message, level = "info", podName = "k8s", counter = 0 }) {
    const safeMessage = trimLogText(String(message || "").trim());
    return {
        id: `log:${Date.now()}:${counter}`,
        time: extractLogTime(safeMessage),
        podName,
        level,
        orchId: null,
        sessionId: null,
        category: "log",
        rawLine: safeMessage,
        message: safeMessage,
        prettyMessage: safeMessage,
    };
}

function sanitizeArtifactFilename(filename) {
    return String(filename || "").replace(/[/\\]/g, "_");
}

function expandUserPath(filePath) {
    const value = String(filePath || "").trim();
    if (!value) return "";
    return value.startsWith("~")
        ? path.join(os.homedir(), value.slice(1))
        : value;
}

function getLocalLogDir() {
    const configured = expandUserPath(process.env.PILOTSWARM_LOG_DIR || "");
    return configured ? path.resolve(configured) : "";
}

function listLocalLogFiles(logDir) {
    if (!logDir || !fileExists(logDir)) return [];
    try {
        return fs.readdirSync(logDir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith(".log"))
            .map((entry) => path.join(logDir, entry.name))
            .sort();
    } catch {
        return [];
    }
}

function readRecentLogLines(filePath, maxBytes = 128 * 1024, maxLines = 200) {
    try {
        const stats = fs.statSync(filePath);
        if (!stats.isFile() || stats.size <= 0) return [];
        const fd = fs.openSync(filePath, "r");
        try {
            const bytesToRead = Math.min(stats.size, maxBytes);
            const buffer = Buffer.alloc(bytesToRead);
            fs.readSync(fd, buffer, 0, bytesToRead, stats.size - bytesToRead);
            let text = buffer.toString("utf8");
            if (bytesToRead < stats.size) {
                const newlineIndex = text.indexOf("\n");
                text = newlineIndex >= 0 ? text.slice(newlineIndex + 1) : "";
            }
            return text
                .split(/\r?\n/u)
                .map((line) => line.trimEnd())
                .filter(Boolean)
                .slice(-maxLines);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return [];
    }
}

function readLogChunk(filePath, start, end) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return "";
    try {
        const fd = fs.openSync(filePath, "r");
        try {
            const length = end - start;
            const buffer = Buffer.alloc(length);
            const bytesRead = fs.readSync(fd, buffer, 0, length, start);
            return buffer.toString("utf8", 0, bytesRead);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return "";
    }
}

function getLocalLogPollIntervalMs() {
    const value = Number.parseInt(process.env.PILOTSWARM_LOG_POLL_INTERVAL_MS || "", 10);
    if (Number.isFinite(value) && value >= 50) return value;
    return 500;
}

function guessArtifactContentType(filename) {
    return guessSharedArtifactContentType(filename, { unknownType: "text/plain" });
}

function spawnDetached(command, args) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const child = spawn(command, args, {
            detached: true,
            stdio: "ignore",
        });
        child.once("error", (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        });
        child.once("spawn", () => {
            if (settled) return;
            settled = true;
            child.unref();
            resolve();
        });
    });
}

function isTerminalOrchestrationStatus(status) {
    return status === "Completed" || status === "Failed" || status === "Terminated";
}

function isTerminalSendError(error) {
    const message = String(error?.message || error || "");
    return /instance is terminal|terminal orchestration|cannot accept new messages/i.test(message);
}

function normalizeCreatableAgent(agent) {
    const name = String(agent?.name || "").trim();
    if (!name) return null;
    return {
        name,
        title: String(agent?.title || "").trim() || (name.charAt(0).toUpperCase() + name.slice(1)),
        description: String(agent?.description || "").trim(),
        splash: typeof agent?.splash === "string" && agent.splash.trim() ? agent.splash : null,
        // Narrow-viewport splash variant. Must be carried alongside `splash`:
        // the session-agent picker (controller.openSessionAgentPicker) forwards
        // both to createSessionForAgent, which persists them to the session's
        // splash / splash_mobile columns. Dropping it here (while keeping
        // `splash`) is why agent sessions stored only the desktop art and the
        // mobile portal had nothing to swap to on narrow screens.
        splashMobile: typeof agent?.splashMobile === "string" && agent.splashMobile.trim() ? agent.splashMobile : null,
        initialPrompt: typeof agent?.initialPrompt === "string" && agent.initialPrompt.trim() ? agent.initialPrompt : null,
        tools: Array.isArray(agent?.tools) ? agent.tools.filter(Boolean) : [],
        // Composition, for the picker's per-package nesting. Baked agents
        // rarely declare these, but a layered app's agents can — Waldemort's
        // specialists are created by its router, and saying so puts them under
        // it in the Built-in section instead of in a flat list of sixteen.
        startedBy: Array.isArray(agent?.startedBy) ? agent.startedBy.filter(Boolean) : [],
        supportsDirectStart: typeof agent?.supportsDirectStart === "boolean" ? agent.supportsDirectStart : undefined,
    };
}

function normalizeAgentIdentity(value) {
    return String(value || "").trim().toLowerCase();
}

function loadBundledDefaultAgents() {
    const agentsByKey = new Map();
    // Resolve the SDK package root through module resolution so the lookup
    // works identically in the monorepo (workspace symlink) and in published
    // installs, regardless of where this file lives inside the app package.
    const candidates = [];
    try {
        const sdkRoot = path.dirname(createRequire(import.meta.url).resolve("pilotswarm-sdk/package.json"));
        candidates.push(path.join(sdkRoot, "plugins", "default-agents", "agents"));
    } catch {
        // pilotswarm-sdk not resolvable — fall through to path heuristics.
    }
    candidates.push(
        path.join(PACKAGE_PARENT_DIR, "..", "sdk", "plugins", "default-agents", "agents"),
        path.join(PACKAGE_PARENT_DIR, "..", "pilotswarm-sdk", "plugins", "default-agents", "agents"),
        path.join(CLI_PACKAGE_ROOT, "node_modules", "pilotswarm-sdk", "plugins", "default-agents", "agents"),
    );

    for (const agentsDir of candidates) {
        if (!fs.existsSync(agentsDir)) continue;
        try {
            for (const agent of loadAgentFiles(agentsDir)) {
                if (!agent || agent.system || agent.name === "default") continue;
                const normalized = normalizeCreatableAgent(agent);
                if (!normalized) continue;
                agentsByKey.set(normalizeAgentIdentity(normalized.name), normalized);
            }
        } catch {}
    }
    return agentsByKey;
}

export function loadSessionCreationMetadataFromPluginDirs(pluginDirs = []) {
    let sessionPolicy = null;
    const agentsByName = new Map();

    for (const pluginDir of pluginDirs) {
        const absDir = path.resolve(pluginDir);
        if (!fs.existsSync(absDir)) continue;

        const policyPath = path.join(absDir, "session-policy.json");
        if (fs.existsSync(policyPath)) {
            try {
                sessionPolicy = JSON.parse(fs.readFileSync(policyPath, "utf-8"));
            } catch {}
        }

        const agentsDir = path.join(absDir, "agents");
        if (!fs.existsSync(agentsDir)) continue;
        try {
            for (const agent of loadAgentFiles(agentsDir)) {
                if (!agent || agent.system || agent.name === "default") continue;
                const normalized = normalizeCreatableAgent(agent);
                if (!normalized) continue;
                agentsByName.set(normalized.name, normalized);
            }
        } catch {}
    }

    const bundledAgents = loadBundledDefaultAgents();
    const requestedBundledAgents = Array.isArray(sessionPolicy?.creation?.bundledAgents)
        ? sessionPolicy.creation.bundledAgents
        : [];
    const appAgentKeys = new Set([...agentsByName.keys()].map((name) => normalizeAgentIdentity(name)));
    const defaultAgentKey = normalizeAgentIdentity(sessionPolicy?.creation?.defaultAgent);

    if (requestedBundledAgents.length === 0) {
        if (defaultAgentKey && bundledAgents.has(defaultAgentKey) && !appAgentKeys.has(defaultAgentKey)) {
            throw new Error(`[PilotSwarm] session-policy.json creation.defaultAgent=${JSON.stringify(sessionPolicy.creation.defaultAgent)} references a bundled default agent but creation.bundledAgents does not opt it in.`);
        }
    } else {
        const requestedKeys = new Set();
        for (const name of requestedBundledAgents) {
            const key = normalizeAgentIdentity(name);
            if (!key || !bundledAgents.has(key)) {
                throw new Error(`[PilotSwarm] session-policy.json creation.bundledAgents contains unknown bundled agent ${JSON.stringify(name)}.`);
            }
            requestedKeys.add(key);
        }
        if (defaultAgentKey && bundledAgents.has(defaultAgentKey) && !requestedKeys.has(defaultAgentKey) && !appAgentKeys.has(defaultAgentKey)) {
            throw new Error(`[PilotSwarm] session-policy.json creation.defaultAgent=${JSON.stringify(sessionPolicy.creation.defaultAgent)} references a bundled default agent but creation.bundledAgents does not opt it in.`);
        }
        for (const key of requestedKeys) {
            if (appAgentKeys.has(key)) continue;
            const agent = bundledAgents.get(key);
            agentsByName.set(agent.name, agent);
            appAgentKeys.add(key);
        }
    }

    const creatableAgents = [...agentsByName.values()];
    return {
        sessionPolicy,
        allowedAgentNames: creatableAgents.map((agent) => agent.name),
        creatableAgents,
    };
}

function buildTerminalSendError(sessionId, session) {
    if (session?.status === "failed" || session?.status === "cancelled" || session?.orchestrationStatus === "Failed") {
        return `Session ${sessionId.slice(0, 8)} is a terminal orchestration and cannot accept new messages.`;
    }

    const statusLabel = String(session?.orchestrationStatus || session?.status || "Unknown");
    return `Session ${sessionId.slice(0, 8)} is a terminal orchestration instance (${statusLabel}) and cannot accept new messages.`;
}

function normalizeUserPrincipal(principal) {
    const provider = String(principal?.provider || "").trim();
    const subject = String(principal?.subject || "").trim();
    if (!provider || !subject) return { ...LOCAL_DEFAULT_USER_PRINCIPAL };
    const email = String(principal?.email || "").trim();
    const displayName = String(principal?.displayName || "").trim();
    return {
        provider,
        subject,
        email: email || null,
        displayName: displayName || null,
    };
}

function resolveUserPrincipalFor(transport, principal) {
    if (principal && principal.provider && principal.subject) {
        return normalizeUserPrincipal(principal);
    }
    return normalizeUserPrincipal(transport.currentUser);
}

/** The non-secret identity fields of a created session's view, when it has them. */
function identityFieldsOf(view) {
    if (!view || typeof view.identityId !== "string") return {};
    return { identityId: view.identityId, identityLabel: view.identityLabel, identityImmutable: true, ...(view.sharing ? { sharing: view.sharing } : {}) };
}

export class NodeSdkTransport {
    constructor({
        store,
        mode,
        currentUser,
        useManagedIdentity,
        cmsFactsDatabaseUrl,
        aadDbUser,
        cmsSchema,
        duroxideSchema,
        factsSchema,
        modelProvidersPath,
        workflowCommands,
        hostExtensions,
        toolsSandboxProviders,
        adminContributions,
        workspaceProvider,
    } = {}) {
        this.store = store;
        this.mode = mode;
        this.useManagedIdentity = useManagedIdentity;
        this.cmsFactsDatabaseUrl = cmsFactsDatabaseUrl;
        this.aadDbUser = aadDbUser;
        this.cmsSchema = cmsSchema;
        this.duroxideSchema = duroxideSchema;
        this.factsSchema = factsSchema;
        this.modelProvidersPath = modelProvidersPath;
        this.hostExtensions = hostExtensions;
        this.toolsSandboxProviders = [
            ...(hostExtensions?.toolsSandboxProviders ?? []),
            ...(toolsSandboxProviders ?? []),
        ];
        this.adminContributions = [
            ...(hostExtensions?.adminContributions ?? []),
            ...(adminContributions ?? []),
        ];
        this.workspaceProvider = workspaceProvider ?? null;
        this.pluginDirs = getPluginDirsFromEnv();
        // Optional EnhancedFactStore (HorizonDB) target. The client and
        // management client each build their own fact store, so they MUST
        // resolve the SAME facts DB as the embedded worker or session
        // cleanup / facts reads would hit the wrong database. Empty unless
        // HORIZON_DATABASE_URL is set. Graph/embedder fields are worker-only
        // and intentionally not forwarded here.
        const horizon = horizonConfigFromEnv();
        this.enhancedFacts = horizon.enhancedFactsDatabaseUrl
            ? {
                enhancedFactsDatabaseUrl: horizon.enhancedFactsDatabaseUrl,
                ...(horizon.enhancedFactsSchema ? { enhancedFactsSchema: horizon.enhancedFactsSchema } : {}),
            }
            : {};
        this.client = null;
        this.artifactStore = createArtifactStore();
        this.mgmt = new PilotSwarmManagementClient({
            store,
            ...(useManagedIdentity !== undefined ? { useManagedIdentity } : {}),
            ...(cmsFactsDatabaseUrl ? { cmsFactsDatabaseUrl } : {}),
            ...(aadDbUser ? { aadDbUser } : {}),
            ...(cmsSchema ? { cmsSchema } : {}),
            ...(duroxideSchema ? { duroxideSchema } : {}),
            ...(factsSchema ? { factsSchema } : {}),
            ...(modelProvidersPath ? { modelProvidersPath } : {}),
            ...this.enhancedFacts,
            pluginDirs: this.pluginDirs,
            blobEnabled: Boolean(process.env.AZURE_STORAGE_ACCOUNT_URL || process.env.AZURE_STORAGE_CONNECTION_STRING),
            artifactStore: this.artifactStore,
            // The Workspace pane: this process's own mount of the workspace
            // roots (PORTAL_WORKSPACE_ROOTS), and the file size limit.
            workspaceFiles: workspaceFilesConfigFromEnv(),
            // canvas-ws commands: off unless PORTAL_CANVAS_COMMANDS_RUNNER is set.
            canvasCommands: canvasCommandsConfigFromEnv(),
            // Workflow: a person's workflow commands; unset, the management client's default (taken, on the full engine).
            ...(workflowCommands !== undefined ? { workflowCommands } : {}),
            // Stage 2.0: whether the workers run script nodes, when this process says (PILOTSWARM_WORKFLOW_SCRIPTS).
            ...workflowScriptsOptionFromEnv(),
            // Trusted host ToolsSandbox providers and AdminContributions registered strictly at startup.
            ...(this.toolsSandboxProviders.length > 0 ? { toolsSandboxProviders: this.toolsSandboxProviders } : {}),
            ...(this.adminContributions.length > 0 ? { adminContributions: this.adminContributions } : {}),
            ...(this.workspaceProvider ? { workspaceProvider: this.workspaceProvider } : {}),
            // The step-kind policy (PILOTSWARM_WORKFLOW_STEP_KINDS); a malformed value stops the portal here.
            ...workflowStepKindsOptionFromEnv(),
        });
        this.sessionHandles = new Map();
        this._liveEventWakeConnected = false;
        this.workers = [];
        this.sessionPolicy = null;
        this.allowedAgentNames = [];
        this.creatableAgents = [];
        this.logProc = null;
        this.logTailHandle = null;
        this.logBuffer = "";
        this.logRestartTimer = null;
        this.logSubscribers = new Set();
        this.logEntryCounter = 0;
        this.kubectlAvailable = null;
        // The local host runs as the local user. Portal deployments override
        // this per-RPC from the auth context inside PortalRuntime.call().
        this.currentUser = currentUser ? normalizeUserPrincipal(currentUser) : { ...LOCAL_DEFAULT_USER_PRINCIPAL };
        this.systemVisibility = String(process.env.SESSIONS_SYSTEM_VISIBILITY || "").trim().toLowerCase() === "admin"
            ? "admin"
            : "read";
    }

    /**
     * Replace the principal that user-scoped RPCs (Admin Console,
     * profile settings, GitHub Copilot key) attach to. Local hosts
     * may set this once at startup; portal hosts pass principals per
     * RPC instead and never call this method.
     */
    setCurrentUser(principal) {
        if (!principal || !principal.provider || !principal.subject) {
            this.currentUser = { ...LOCAL_DEFAULT_USER_PRINCIPAL };
            return;
        }
        this.currentUser = normalizeUserPrincipal(principal);
    }

    /**
     * Who authorizes a contact with an identity
     * session. The portal always names it (`options.identityAccess`, from the
     * authenticated request, possibly null); a local host acts as its own
     * user. Nothing else reaches an identity session.
     */
    _identityAccess(options) {
        if (options && Object.prototype.hasOwnProperty.call(options, "identityAccess")) return options.identityAccess ?? null;
        const user = this.currentUser;
        return user?.provider && user?.subject ? { owner: { provider: user.provider, subject: user.subject } } : null;
    }

    /** Which of these sessions a person may see: their own, shared or granted ones, under each identity's sharing policy. */
    async filterVisibleSessionIds(sessionIds, viewer) {
        return this.mgmt._catalog.filterVisibleSessionIds(sessionIds, viewer, false);
    }

    async _assertIdentityContact(sessionId, options, action, { sharedWrite = false } = {}) {
        await checkSessionInteraction(this.mgmt?._catalog, { access: this._identityAccess(options) }, sessionId, { action, sharedWrite });
    }

    getCurrentUserPrincipal() {
        return { ...this.currentUser };
    }

    _createClientInstance(options) {
        return new PilotSwarmClient(options);
    }

    notifySessionEventWake(sessionId, maxSeq = null) {
        this.client?._notifySessionEvent?.(sessionId, maxSeq);
    }

    setLiveEventWakeConnected(connected) {
        this._liveEventWakeConnected = Boolean(connected);
        this.client?._setLiveEventWakeConnected?.(this._liveEventWakeConnected);
    }

    async start() {
        const workerCount = this.mode === "remote" ? 0 : parseInt(process.env.WORKERS || "4", 10);
        if (workerCount > 0) {
            this.workers = await startEmbeddedWorkers({
                count: workerCount,
                store: this.store,
                ...(this.toolsSandboxProviders.length > 0 ? { toolsSandboxProviders: this.toolsSandboxProviders } : {}),
                ...(this.adminContributions.length > 0 ? { adminContributions: this.adminContributions } : {}),
                ...(this.workspaceProvider ? { workspaceProvider: this.workspaceProvider } : {}),
            });
        }
        const sessionCreationMetadata = this.resolveSessionCreationMetadata();
        this.sessionPolicy = sessionCreationMetadata.sessionPolicy;
        this.allowedAgentNames = sessionCreationMetadata.allowedAgentNames;
        this.creatableAgents = sessionCreationMetadata.creatableAgents;
        await this.mgmt.start();
        this.client = this._createClientInstance({
            store: this.store,
            ...(this.useManagedIdentity !== undefined ? { useManagedIdentity: this.useManagedIdentity } : {}),
            ...(this.cmsFactsDatabaseUrl ? { cmsFactsDatabaseUrl: this.cmsFactsDatabaseUrl } : {}),
            ...(this.aadDbUser ? { aadDbUser: this.aadDbUser } : {}),
            ...(this.cmsSchema ? { cmsSchema: this.cmsSchema } : {}),
            ...(this.duroxideSchema ? { duroxideSchema: this.duroxideSchema } : {}),
            ...(this.factsSchema ? { factsSchema: this.factsSchema } : {}),
            ...(this.modelProvidersPath ? { modelProvidersPath: this.modelProvidersPath } : {}),
            ...this.enhancedFacts,
            ...(this.sessionPolicy ? { sessionPolicy: this.sessionPolicy } : {}),
            allowedAgentNames: this.allowedAgentNames,
            ...(this.toolsSandboxProviders.length > 0 ? { toolsSandboxProviders: this.toolsSandboxProviders } : {}),
            ...(this.workspaceProvider ? { workspaceProvider: this.workspaceProvider } : {}),
        });
        if (typeof this.mgmt._sharedClientStorage === "function" && typeof this.client._startOnShared === "function") {
            await this.client._startOnShared(this.mgmt._sharedClientStorage());
        } else {
            await this.client.start();
        }
        this.client._setLiveEventWakeConnected?.(this._liveEventWakeConnected);

        this._webhookConfig = readWebhookIngressConfig();
        try {
            const { config, runtime } = createHostWebhookRuntime(this, { config: this._webhookConfig });
            this._webhookConfig = config;
            this._webhookRuntime = runtime;
            if (config.enabled) {
                this._webhookRuntime.start();
            }
        } catch (err) {
            if (this._webhookConfig.enabled) throw err;
            this._webhookRuntime = null;
        }
    }

    async stop() {
        this.sessionHandles.clear();
        await this.stopLogTail();
        if (this._webhookRuntime) {
            await this._webhookRuntime.stop().catch(() => {});
            this._webhookRuntime = null;
        }
        // Stop client BEFORE mgmt so borrowed PG pools remain open while client drains active waits.
        if (this.client) {
            await this.client.stop().catch(() => {});
            this.client = null;
        }
        await Promise.allSettled([
            this.mgmt.stop(),
            stopEmbeddedWorkers(this.workers),
        ]);
    }

    getWebhookConfig() {
        return this._webhookConfig ?? readWebhookIngressConfig();
    }

    getWebhookRuntime() {
        return this._webhookRuntime ?? null;
    }

    getWebhookCapabilities() {
        const cfg = this.getWebhookConfig();
        return {
            enabled: Boolean(cfg.enabled),
            publicOrigin: cfg.publicOrigin ?? null,
        };
    }

    // ── Durable Signals & Webhooks ──────────────────────────────────────

    async raiseSignal(sessionId, name, opts = {}) {
        return this.mgmt.raiseSignal(sessionId, name, opts);
    }

    async getSessionSignalState(sessionId) {
        return this.mgmt.getSessionSignalState(sessionId);
    }

    async createSignalEndpoint(sessionId, signalName, opts = {}) {
        return this.mgmt.createSignalEndpoint(sessionId, signalName, {
            ...opts,
            publicOrigin: opts.publicOrigin ?? this.getWebhookConfig().publicOrigin ?? null,
        });
    }

    async listSignalEndpoints(sessionId) {
        return this.mgmt.listSignalEndpoints(sessionId);
    }

    async revokeSignalEndpoint(endpointId, opts = {}) {
        return this.mgmt.revokeSignalEndpoint(endpointId, opts);
    }

    async createWebhookConnector(input, opts = {}) {
        return this.mgmt.createWebhookConnector(input, opts);
    }

    async listWebhookConnectors(opts = {}) {
        return this.mgmt.listWebhookConnectors(opts);
    }

    async updateWebhookConnector(connectorId, patch, opts = {}) {
        return this.mgmt.updateWebhookConnector(connectorId, patch, opts);
    }

    async revokeWebhookConnector(connectorId, opts = {}) {
        return this.mgmt.revokeWebhookConnector(connectorId, opts);
    }

    async createWebhookSessionTemplate(input, opts = {}) {
        return this.mgmt.createWebhookSessionTemplate(input, opts);
    }

    async listWebhookSessionTemplates(opts = {}) {
        return this.mgmt.listWebhookSessionTemplates(opts);
    }

    async updateWebhookSessionTemplate(templateId, patch, opts = {}) {
        return this.mgmt.updateWebhookSessionTemplate(templateId, patch, opts);
    }

    async revokeWebhookSessionTemplate(templateId, opts = {}) {
        return this.mgmt.revokeWebhookSessionTemplate(templateId, opts);
    }

    async createWebhookBinding(input, opts = {}) {
        return this.mgmt.createWebhookBinding(input, opts);
    }

    async listWebhookBindings(opts = {}) {
        return this.mgmt.listWebhookBindings(opts);
    }

    async updateWebhookBinding(bindingId, patch, opts = {}) {
        return this.mgmt.updateWebhookBinding(bindingId, patch, opts);
    }

    async revokeWebhookBinding(bindingId, opts = {}) {
        return this.mgmt.revokeWebhookBinding(bindingId, opts);
    }

    async testWebhookBinding(bindingId, samplePayload, opts = {}) {
        return this.mgmt.testWebhookBinding(bindingId, samplePayload, opts);
    }

    async listWebhookReceipts(query = {}, opts = {}) {
        return this.mgmt.listWebhookReceipts(query, opts);
    }

    async getWebhookReceipt(receiptId, opts = {}) {
        return this.mgmt.getWebhookReceipt(receiptId, opts);
    }

    async replayWebhookReceipt(receiptId, opts = {}) {
        return this.mgmt.replayWebhookReceipt(receiptId, opts);
    }

    async getWebhookMetrics() {
        return this.mgmt.getWebhookMetrics();
    }

    async getWebhookRetentionPolicy() {
        return this.mgmt.getWebhookRetentionPolicy();
    }

    async updateWebhookRetentionPolicy(patch, opts = {}) {
        return this.mgmt.updateWebhookRetentionPolicy(patch, opts);
    }

    resolveSessionCreationMetadata() {
        if (this.workers.length > 0) {
            const firstWorker = this.workers[0];
            const creatableAgents = Array.isArray(firstWorker?.loadedAgents)
                ? firstWorker.loadedAgents.map((agent) => normalizeCreatableAgent(agent)).filter(Boolean)
                : [];
            return {
                sessionPolicy: firstWorker?.sessionPolicy || null,
                allowedAgentNames: Array.isArray(firstWorker?.allowedAgentNames) ? firstWorker.allowedAgentNames.filter(Boolean) : creatableAgents.map((agent) => agent.name),
                creatableAgents,
            };
        }
        return loadSessionCreationMetadataFromPluginDirs(getPluginDirsFromEnv());
    }

    async listCreatableAgents(viewer = null, isAdmin = true) {
        const baked = this.creatableAgents.map((agent) => ({ ...agent, source: "builtin" }));
        const registry = await this._listRegistryCreatableAgents(viewer, isAdmin);
        // Baked agents are deployment code — they win a (normalized) name
        // collision; the colliding registry entry is dropped, matching the
        // validator that refuses such packages going forward.
        const taken = new Set(baked.map((agent) => normalizeAgentName(agent.name)));
        const merged = [...baked];
        for (const entry of registry) {
            if (taken.has(normalizeAgentName(entry.name))) {
                // Baked wins by design — but never silently: the package's
                // agent is unreachable until it renames.
                console.warn(`[transport] package agent "${entry.name}" (${entry.packageName}) collides with a baked agent and is hidden from the catalog`);
                continue;
            }
            taken.add(normalizeAgentName(entry.name));
            merged.push(entry);
        }
        return merged;
    }

    /** Registry package agents as creatable-agent entries, viewer-scoped. */
    async _listRegistryCreatableAgents(viewer, isAdmin) {
        try {
            const packages = await this.mgmt.listAgentPackages(viewer, Boolean(isAdmin));
            // Ownership is decided HERE, where the viewer's identity is known.
            // An ADMIN sees every user's user-scoped packages, so "scope is
            // user" does not mean "mine" — grouping on scope alone filed other
            // people's agents onto the caller's shelf. Sending a boolean rather
            // than the owner's identifiers keeps the catalog from telling every
            // caller who installed what. No viewer at all (single-user or
            // auth-disabled) means any user-scoped package is the caller's.
            const principalKey = (principal) => (principal?.provider && principal?.subject
                ? `${principal.provider}:${principal.subject}`.toLowerCase()
                : null);
            const viewerKey = principalKey(viewer);
            const entries = [];
            for (const pkg of packages) {
                if (!pkg.enabled || !pkg.active) continue;
                const ownerKey = principalKey(pkg.owner);
                const mine = pkg.scope === "user" && (viewerKey === null || ownerKey === viewerKey);
                // Someone else's user-scoped package is not creatable by anyone
                // but its owner — not even an admin. The catalog hands admins
                // every user's packages so the Agent Package MANAGER can
                // administer them; the picker is a "what can I start" list, and
                // listing agents an admin should not instantiate (and naming
                // whose they are) belongs to the manager, not here.
                if (pkg.scope === "user" && !mine) continue;
                const agents = Array.isArray(pkg.active.manifest?.agents) ? pkg.active.manifest.agents : [];
                for (const agent of agents) {
                    if (!agent?.name) continue;
                    entries.push({
                        name: agent.name,
                        title: agent.title || undefined,
                        description: agent.description || undefined,
                        tools: Array.isArray(agent.tools) ? agent.tools : undefined,
                        // Carried so a PACKAGE agent presents itself like a
                        // baked one: the picker sends these with the create
                        // call, so without them a package agent could neither
                        // self-start (initialPrompt) nor show its own splash.
                        splash: typeof agent.splash === "string" && agent.splash.trim() ? agent.splash : undefined,
                        splashMobile: typeof agent.splashMobile === "string" && agent.splashMobile.trim() ? agent.splashMobile : undefined,
                        initialPrompt: typeof agent.initialPrompt === "string" && agent.initialPrompt.trim() ? agent.initialPrompt : undefined,
                        startedBy: Array.isArray(agent.startedBy) && agent.startedBy.length ? agent.startedBy : undefined,
                        supportsDirectStart: typeof agent.supportsDirectStart === "boolean" ? agent.supportsDirectStart : undefined,
                        source: "package",
                        packageId: pkg.packageId,
                        packageName: pkg.name,
                        // Friendly section header. plugin.json "title" when the
                        // author set one; the DNS-label name otherwise.
                        packageTitle: pkg.active.manifest?.title || undefined,
                        packageSemver: pkg.active.semver,
                        scope: pkg.scope,
                        mine,
                        ownerLabel: pkg.createdBy || pkg.owner?.subject || null,
                    });
                }
            }
            return entries;
        } catch (err) {
            console.warn(`[transport] agent-package catalog unavailable: ${err?.message || err}`);
            return [];
        }
    }

    /**
     * Enforce user-scope visibility at create time and admit package agents
     * into the client's live allowlist. Baked agents pass through untouched.
     */
    async _authorizePackageAgentCreate(agentName, owner, isAdmin) {
        const normalized = normalizeAgentName(agentName);
        const baked = this.creatableAgents.find((agent) => normalizeAgentName(agent.name) === normalized);
        if (baked) return baked.name;
        const registry = await this._listRegistryCreatableAgents(owner, isAdmin);
        const match = registry.find((entry) => normalizeAgentName(entry.name) === normalized);
        if (!match) {
            // Either the agent doesn't exist or it is a user-scope package the
            // caller can't see — same answer either way (no existence oracle).
            const err = new Error(`agent "${agentName}" is not available to you`);
            err.code = "FORBIDDEN";
            throw err;
        }
        // Client holds this.allowedAgentNames BY REFERENCE (live getter) —
        // pushing here makes the delegated create pass client validation even on a package-only cold host.
        if (!this.allowedAgentNames.includes(match.name)) {
            this.allowedAgentNames.push(match.name);
        }
        return match.name;
    }

    // ── Agent packages: registry CRUD (portal ops surface) ──────

    async listAgentPackages(owner = this.currentUser, isAdmin = true) {
        return this.mgmt.listAgentPackages(owner, Boolean(isAdmin));
    }

    async getAgentPackage(name, owner, isAdmin, selector = null) {
        if (arguments.length <= 2) {
            selector = owner ?? null;
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.getAgentPackage(name, owner, Boolean(isAdmin), selector);
    }





    async listAgentWorkerState() {
        return this.mgmt.listAgentWorkerState();
    }

    async listWorkers() {
        return this.mgmt.listWorkers();
    }

    async setAgentPackageScope(name, scope, owner, isAdmin, selector = null) {
        if (arguments.length <= 3) {
            selector = owner ?? null;
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.setAgentPackageScope(name, scope, owner, Boolean(isAdmin), selector);
    }

    async setAgentPackageEnabled(name, enabled, owner, isAdmin, selector = null) {
        if (arguments.length <= 3) {
            selector = owner ?? null;
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.setAgentPackageEnabled(name, enabled, owner, Boolean(isAdmin), selector);
    }

    async grantAgentPackageEditor(name, grantee, owner, isAdmin) {
        if (arguments.length <= 2) {
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.grantAgentPackageEditor(name, grantee, owner, Boolean(isAdmin));
    }

    async revokeAgentPackageEditor(name, grantee, owner, isAdmin) {
        if (arguments.length <= 2) {
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.revokeAgentPackageEditor(name, grantee, owner, Boolean(isAdmin));
    }

    async listAgentPackageEditors(name) {
        return this.mgmt.listAgentPackageEditors(name);
    }

    async pinAgentPackageVersion(name, semver, owner, isAdmin, selector = null) {
        if (arguments.length <= 3) {
            selector = owner ?? null;
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.pinAgentPackageVersion(name, semver, owner, Boolean(isAdmin), selector);
    }

    async deleteAgentPackage(name, owner, isAdmin, selector = null) {
        if (arguments.length <= 2) {
            selector = owner ?? null;
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.deleteAgentPackage(name, owner, Boolean(isAdmin), selector);
    }

    /**
     * Publish an existing version's exact bytes into the same-named package
     * in the OTHER scope. This is the "update the shared package from my
     * tested user copy" path the console's promote button cannot express —
     * promote MOVES a row and refuses when the shared name already exists;
     * this adds a version to it instead.
     */
    async republishAgentPackageVersion(name, semver, targetScope, owner, isAdmin, opts = {}) {
        if (arguments.length <= 4) {
            opts = { selector: owner ?? null };
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.republishAgentPackageVersion(name, semver, targetScope, owner, Boolean(isAdmin), {
            createdBy: opts.createdBy || owner?.email || owner?.displayName
                || (owner?.provider && owner?.subject ? `${owner.provider}:${owner.subject}` : "system"),
            selector: opts.selector ?? null,
        });
    }

    /** Inline-files upload → the one publish pipeline. ≤ 2 MB decoded. */
    async uploadAgentPackage(files, scope, owner, isAdmin) {
        if (arguments.length <= 2) {
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.uploadAgentPackage(files, scope, owner, Boolean(isAdmin), {
            createdBy: owner?.email || owner?.displayName || undefined,
            reservedAgentNames: this._reservedAgentNames(),
            reservedMcpServerNames: this._reservedMcpServerNames(),
        });
    }

    /**
     * Deployment MCP catalog entries restricted with `allowedAgents`. A
     * package defining one of these names would be dropped by every worker,
     * so publish refuses it. Read from the same plugin dirs the workers load.
     */
    _reservedMcpServerNames() {
        if (!this._reservedMcpNamesCache) {
            this._reservedMcpNamesCache = (() => {
                try { return listDeploymentMcpServerNames(this.pluginDirs ?? getPluginDirsFromEnv()); } catch { return []; }
            })();
        }
        return this._reservedMcpNamesCache;
    }

    _reservedAgentNames() {
        if (!this._reservedNamesCache) {
            const bundled = (() => { try { return listBundledAgentNames(); } catch { return []; } })();
            if (bundled.length === 0) {
                // System agent names (sweeper, resourcemgr, …) live ONLY here —
                // an empty list means packages could shadow them silently.
                console.warn("[transport] listBundledAgentNames returned nothing — bundled plugins/ missing from the SDK install? Reserved-name validation is degraded.");
            }
            this._reservedNamesCache = [
                ...bundled,
                ...this.creatableAgents.map((agent) => agent.name),
            ];
        }
        return this._reservedNamesCache;
    }

    async getAgentPackageTree(name, semver, owner, isAdmin, selector = null) {
        if (arguments.length <= 3) {
            selector = owner ?? null;
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.getAgentPackageTree(name, semver, owner, Boolean(isAdmin), selector);
    }

    async getAgentPackageFile(name, semver, filePath, owner, isAdmin, selector = null) {
        if (arguments.length <= 4) {
            selector = owner ?? null;
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.getAgentPackageFile(name, semver, filePath, owner, Boolean(isAdmin), selector);
    }

    async downloadAgentPackage(name, semver, owner, isAdmin, selector = null) {
        if (arguments.length <= 3) {
            selector = owner ?? null;
            owner = this.currentUser;
            isAdmin = true;
        }
        return this.mgmt.downloadAgentPackage(name, semver, owner, Boolean(isAdmin), selector);
    }

    getWorkerCount() {
        return this.workers.length || (this.mode === "remote" ? 0 : parseInt(process.env.WORKERS || "4", 10));
    }

    getLogConfig() {
        const localLogDir = getLocalLogDir();
        if (localLogDir) {
            const exists = fileExists(localLogDir);
            return {
                available: exists,
                availabilityReason: exists
                    ? ""
                    : `Log tailing disabled: local log directory ${JSON.stringify(localLogDir)} does not exist.`,
            };
        }

        const hasInClusterConfig = hasInClusterK8sAccess();
        const hasKubectlConfig = hasExplicitKubectlConfig();
        if (hasInClusterConfig) {
            return {
                available: true,
                availabilityReason: "",
            };
        }

        if (hasKubectlConfig) {
            if (this.kubectlAvailable == null) {
                this.kubectlAvailable = isKubectlAvailable();
            }
            return {
                available: this.kubectlAvailable,
                availabilityReason: this.kubectlAvailable
                    ? ""
                    : "Log tailing disabled: kubectl is not installed in this environment.",
            };
        }

        return {
            available: false,
            availabilityReason: "Log tailing disabled: no K8S_CONTEXT/KUBECONFIG or in-cluster Kubernetes access detected.",
        };
    }

    getAuthContext() {
        return {
            principal: null,
            authorization: {
                allowed: true,
                role: null,
                reason: "Local transport",
                matchedGroups: [],
            },
        };
    }

    /**
     * Placements are viewer-private, so every read path must scope to the
     * same principal the write path (placeSessionsInGroup / createSessionGroup)
     * uses — otherwise the local host writes placements it can never read back
     * (grouping would appear to succeed but never render). Local hosts resolve
     * to the current/default user.
     */
    _placementViewer() {
        const resolved = resolveUserPrincipalFor(this, null);
        return { provider: resolved.provider, subject: resolved.subject };
    }

    async listSessions() {
        return this.mgmt.listSessions(this._placementViewer());
    }

    async listSessionGroups() {
        return this.mgmt.listSessionGroups(this._placementViewer());
    }

    async createSessionGroup(input) {
        const safeInput = input && typeof input === "object" ? input : {};
        // Groups are private per-user organization: an ownerless group can
        // never receive placements, so Local hosts that omit the owner
        // key entirely get the transport's current user stamped. The portal
        // runtime always sends an explicit owner key (resolved from the auth
        // context) and passes through untouched.
        if (Object.hasOwn(safeInput, "owner")) {
            return this.mgmt.createSessionGroup(safeInput);
        }
        return this.mgmt.createSessionGroup({
            ...safeInput,
            owner: resolveUserPrincipalFor(this, null),
        });
    }

    async updateSessionGroup(groupId, patch) {
        return this.mgmt.updateSessionGroup(groupId, patch || {});
    }

    async assignSessionsToGroup(groupId, sessionIds) {
        return this.mgmt.assignSessionsToGroup(groupId, sessionIds || []);
    }

    async moveSessionsToGroup(groupId, sessionIds) {
        return this.mgmt.moveSessionsToGroup(groupId ?? null, sessionIds || []);
    }

    /**
     * Viewer-private placement (groupId null = ungroup). The placing viewer
     * defaults to the transport's current user (Local hosts); the portal
     * runtime dispatches through `transport.mgmt` with the authenticated
     * principal instead. Direct mode has no ownership enforcement, so the
     * viewer is passed with isAdmin (every live session is readable).
     */
    async placeSessionsInGroup(sessionIds, groupId, viewer) {
        const resolved = resolveUserPrincipalFor(this, viewer);
        return this.mgmt.placeSessionsInGroup(
            { provider: resolved.provider, subject: resolved.subject, isAdmin: true },
            sessionIds || [],
            groupId ?? null,
        );
    }

    async getChildOutcome(childSessionId) {
        return this.mgmt.getChildOutcome(childSessionId);
    }

    async listChildOutcomes(parentSessionId) {
        return this.mgmt.listChildOutcomes(parentSessionId);
    }

    async listSessionsPage(opts) {
        const safeOpts = opts && typeof opts === "object" ? opts : {};
        return this.mgmt.listSessionsPage({ ...safeOpts, placement: safeOpts.placement ?? this._placementViewer() });
    }

    async listSessionsVisible(viewer) {
        return this.mgmt.listSessionsVisible(viewer, this._placementViewer());
    }

    async listKnownUsers(opts) {
        return this.mgmt.listKnownUsers(opts);
    }

    async getSession(sessionId) {
        return this.mgmt.getSession(sessionId, this._placementViewer());
    }

    // ── Session sharing / access (security model) ────────────────

    async getSessionAccess(sessionId, viewer) {
        const resolved = resolveUserPrincipalFor(this, viewer);
        const access = await this.mgmt.getSessionAccess(sessionId, resolved);
        return access ? {
            ...access,
            systemVisibility: access.isSystem ? this.systemVisibility : null,
        } : null;
    }

    /** Identity sessions: identity binding of a session (null = missing). Throws when unavailable (fail closed). */
    async getSessionIdentity(sessionId) {
        return this.mgmt.getSessionIdentity(sessionId);
    }

    /** Identity sessions: Map<sessionId, identity> for the given ids. Throws when unavailable (fail closed). */
    async getSessionIdentities(sessionIds, opts) {
        return this.mgmt.getSessionIdentities(sessionIds, opts);
    }

    /** Identity sessions: one token approval request (null = unknown). */
    async getIdentityTokenRequest(requestId) {
        return this.mgmt.getIdentityTokenRequest(requestId);
    }

    /** Identity sessions: write the sealed handoff (or denial) for a pending request. */
    async writeIdentityTokenHandoff(row) {
        return this.mgmt.writeIdentityTokenHandoff(row);
    }

    /** Identity sessions: the owner's cached-token rows (no token material). */
    async listOwnerIdentityTokens(input) {
        return this.mgmt.listOwnerIdentityTokens(input);
    }

    /** Identity sessions: the owner's pending token approval requests (no token material). */
    async listOwnerIdentityTokenRequests(input) {
        return this.mgmt.listOwnerIdentityTokenRequests(input);
    }

    /** Identity sessions: the owner's audit rows of the calls made as them in one session tree (the portal projects them). */
    async listOwnerIdentityToolCalls(input) {
        return this.mgmt.listOwnerIdentityToolCalls(input);
    }

    /** Identity sessions: the owner's sessions waiting on their approval (ids, resource and time only). */
    async listOwnerIdentityTokenWaiting(input) {
        return this.mgmt.listOwnerIdentityTokenWaiting(input);
    }

    /** Identity sessions: the owner's wake clears one session's waiting flag. */
    async clearIdentityTokenWaiting(input) {
        return this.mgmt.clearIdentityTokenWaiting(input);
    }

    /** Identity sessions: the owner's revoke marker (one tree, or all); takes effect at once, deletes nothing. */
    async revokeIdentityTokens(input) {
        return this.mgmt.revokeIdentityTokens(input);
    }

    /** Identity sessions: remove the owner's revoked rows (idempotent background sweep). */
    async sweepRevokedIdentityTokens(input) {
        return this.mgmt.sweepRevokedIdentityTokens(input);
    }

    /** Identity sessions: the owner's revoke progress. */
    async getOwnerIdentityTokenRevokeStatus(input) {
        return this.mgmt.getOwnerIdentityTokenRevokeStatus(input);
    }

    /** What a person may send to a session by its workflow lineage (workflow agent states refuse human input). */
    async getWorkflowInputPolicy(sessionId) {
        return typeof this.mgmt.getWorkflowInputPolicy === "function" ? this.mgmt.getWorkflowInputPolicy(sessionId) : null;
    }

    async setSessionVisibility(sessionId, visibility, auditActor) {
        return this.mgmt.setSessionVisibility(sessionId, visibility, auditActor ?? this.currentUser);
    }

    async grantSessionShare(sessionId, grantee, access, grantedBy, auditActor) {
        return this.mgmt.grantSessionShare(sessionId, grantee, access, grantedBy, auditActor ?? this.currentUser);
    }

    async revokeSessionShare(sessionId, grantee) {
        return this.mgmt.revokeSessionShare(sessionId, grantee);
    }

    async listSessionShares(sessionId) {
        return this.mgmt.listSessionShares(sessionId);
    }

    async recordAuthzAudit(entry) {
        return this.mgmt.recordAuthzAudit(entry);
    }

    async recordUserRole(principal, role) {
        return this.mgmt.recordUserRole(principal, role);
    }

    async listAuthzAudit(opts) {
        return this.mgmt.listAuthzAudit(opts);
    }

    async getOrchestrationStats(sessionId) {
        return this.mgmt.getOrchestrationStats(sessionId);
    }

    async getSessionMetricSummary(sessionId) {
        return this.mgmt.getSessionMetricSummary(sessionId);
    }

    async getSessionFootprint(sessionId) {
        return this.mgmt.getSessionFootprint(sessionId);
    }

    async getSessionWorkspace(sessionId) {
        return this.mgmt.getSessionWorkspace(sessionId);
    }

    /**
     * Workflow: the read-only view of a workflow session (readWorkflow). Authorization is the caller's (the portal gates session:read).
     * Phase 3 I7: a re-run plan (rerunPlan) says whether its reader may start it: `context.principal` (the portal's signed-in
     * caller), else this transport's user.
     */
    async readWorkflow(sessionId, options = {}, context = undefined) {
        if (context !== undefined) return this.mgmt.readWorkflow(sessionId, options, context);
        if (options?.rerunPlan === undefined || options?.rerunPlan === null) return this.mgmt.readWorkflow(sessionId, options);
        return this.mgmt.readWorkflow(sessionId, options, { principal: this._definitionPrincipal({}) });
    }

    /** Stage 2.1: a session's Workflow Definitions (list, read; a person's save, start and delete with its principal). */
    async listSessionWorkflowDefinitions(sessionId, options = {}) {
        return this.mgmt.listSessionWorkflowDefinitions(sessionId, options);
    }

    async readSessionWorkflowDefinition(sessionId, ref = {}) {
        return this.mgmt.readSessionWorkflowDefinition(sessionId, ref);
    }

    _definitionPrincipal(options) {
        return Object.prototype.hasOwnProperty.call(options ?? {}, "principal") ? options.principal
            : this.currentUser?.provider && this.currentUser?.subject
                ? { provider: this.currentUser.provider, subject: this.currentUser.subject, displayName: this.currentUser.displayName ?? null } : null;
    }

    async readSessionWorkflowCard(sessionId, ref) {
        return this.mgmt.readSessionWorkflowCard(sessionId, ref);
    }

    async readWorkflowSkills(options = {}) {
        return this.mgmt.readWorkflowSkills(options);
    }

    async validateWorkflowDefinition(yaml) {
        return this.mgmt.validateWorkflowDefinition(yaml);
    }

    async saveSessionWorkflowDefinition(sessionId, request, options = {}) {
        return this.mgmt.saveSessionWorkflowDefinition(sessionId, request, {
            principal: this._definitionPrincipal(options),
            ...(options?.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}),
        });
    }

    async startSessionWorkflowDefinition(sessionId, request, options = {}) {
        return this.mgmt.startSessionWorkflowDefinition(sessionId, request, {
            principal: this._definitionPrincipal(options),
            ...(options?.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}),
        });
    }

    async deleteSessionWorkflowDefinition(sessionId, request, options = {}) {
        return this.mgmt.deleteSessionWorkflowDefinition(sessionId, request, {
            principal: this._definitionPrincipal(options),
            ...(options?.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}),
        });
    }

    /** Stage 2.3: a person's Make a copy of a package's locked definition, and taking a package's newer version. */
    async copySessionWorkflowDefinition(sessionId, request, options = {}) {
        return this.mgmt.copySessionWorkflowDefinition(sessionId, request, {
            principal: this._definitionPrincipal(options),
            ...(options?.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}),
        });
    }

    async updateSessionWorkflowPackage(sessionId, request, options = {}) {
        return this.mgmt.updateSessionWorkflowPackage(sessionId, request, {
            principal: this._definitionPrincipal(options),
            ...(options?.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}),
        });
    }

    /** Stage 2.3 (P1): the package Workflow Definitions `viewer` can make a session for (the picker's Workflows group). */
    async listCreatableWorkflows(viewer = null) {
        const who = viewer ?? (this.currentUser?.provider && this.currentUser?.subject ? this.currentUser : null);
        return this.mgmt.listCreatableWorkflows(who ? { provider: who.provider, subject: who.subject } : null);
    }

    /**
     * Stage 2.3 (P2, P3, D8) / Phase 4: delegates to PilotSwarmManagementClient.createSessionForWorkflow
     * while preserving separate principal (from owner ?? currentUser) vs owner (only when given).
     */
    async createSessionForWorkflow(ref, opts = {}) {
        if (!this.client) throw new Error("NodeSdkTransport is not started");
        const viewer = opts?.owner ?? (this.currentUser?.provider && this.currentUser?.subject ? this.currentUser : null);
        const principal = viewer
            ? { provider: viewer.provider, subject: viewer.subject, displayName: viewer.displayName ?? viewer.email ?? null }
            : null;
        const created = await this.mgmt.createSessionForWorkflow(ref, {
            ...opts,
            principal,
            client: this.client,
            onSession: (s) => this.sessionHandles.set(s.sessionId, s),
        });
        if (!created.toolsSandbox && principal && typeof this.mgmt._bindCreatedSessionToolsSandbox === "function") {
            const caller = {
                provider: principal.provider,
                subject: principal.subject,
                displayName: principal.displayName ?? null,
                isAdmin: false,
                adminScope: "unrestricted",
                roles: ["user"],
            };
            try {
                const boundSandbox = await this.mgmt._bindCreatedSessionToolsSandbox(caller, {
                    sessionId: created.sessionId,
                    visibility: opts?.visibility ?? null,
                    ...(opts?.toolsSandbox !== undefined ? { toolsSandbox: opts.toolsSandbox } : {}),
                });
                return { ...created, toolsSandbox: boundSandbox };
            } catch (err) {
                await this.mgmt.deleteSession(created.sessionId, "ToolsSandbox binding failed").catch(() => {});
                throw err;
            }
        }
        return created;
    }

    /**
     * Workflow: a person's command to a workflow session (updateWorkflow; taken unless this transport was created with
     * `workflowCommands: null`).
     * Authorization is the caller's (the portal gates session:manage);
     * `options.principal` is the signed-in caller, recorded as the actor. In
     * the host's direct mode it is the host's own user, when one is known.
     */
    async updateWorkflow(sessionId, command, options = {}, hostAttestation = undefined) {
        // The portal always names the caller (null: no signed-in user); the host names none, and its own user is the caller.
        const principal = Object.prototype.hasOwnProperty.call(options ?? {}, "principal") ? options.principal
            : this.currentUser?.provider && this.currentUser?.subject ? { provider: this.currentUser.provider, subject: this.currentUser.subject } : null;
        // The session the command comes from, when the portal passes one on (review SF-2).
        const forwardedOptions = {
            principal, identityAccess: this._identityAccess(options),
            ...(options?.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}),
        };
        // Forward the portal host's trailing admin attestation only when explicitly attested on the host-only channel.
        if (hostAttestation !== null && typeof hostAttestation === "object" && hostAttestation.portalAdmin === true) {
            return this.mgmt.updateWorkflow(sessionId, command, forwardedOptions, { portalAdmin: true });
        }
        return this.mgmt.updateWorkflow(sessionId, command, forwardedOptions);
    }

    /** Workflow: deliver a typed message to a workflow session waiting at an open receive step. */
    async sendWorkflowInput(sessionId, input, options = {}) {
        const principal = Object.prototype.hasOwnProperty.call(options ?? {}, "principal") ? options.principal
            : this.currentUser?.provider && this.currentUser?.subject ? { provider: this.currentUser.provider, subject: this.currentUser.subject } : null;
        return this.mgmt.sendWorkflowInput(sessionId, input, { principal, identityAccess: this._identityAccess(options),
            ...(options?.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}) });
    }

    /**
     * Workflow support as this host takes it now (design 04, D11): what the
     * portal's bootstrap advertises as `workflows`, from the management
     * client's configuration (getWorkflowCapabilities). It changes nothing.
     */
    async getWorkflowCapabilities() {
        return this.mgmt.getWorkflowCapabilities();
    }

    /**
     * What owner-bound sessions may use here, for the UI: the same fields as the portal bootstrap's userSessions (the
     * identities whose canvas pages and HTML previews run scripts).
     */
    getUserSessionCapabilities() {
        return { canvasScriptIdentities: canvasScriptIdentityIds() };
    }

    /** What a session's bound identity declares it may use (policy.features); restrictive when it does not resolve. */
    async getSessionIdentityFeatures(sessionId) {
        return this.mgmt.getSessionIdentityFeatures(sessionId);
    }

    async setSessionWorkspace(sessionId, input = {}, options = {}) {
        return this.mgmt.setSessionWorkspace(sessionId, input, { ...options, identityAccess: this._identityAccess(options) });
    }

    async retrySessionWorkspace(sessionId, options = {}) {
        return this.mgmt.retrySessionWorkspace(sessionId, { ...options, identityAccess: this._identityAccess(options) });
    }

    async listSessionWorkspaceFolders(sessionId) {
        return this.mgmt.listSessionWorkspaceFolders(sessionId);
    }

    async sessionWorkspaceFiles(sessionId, call = {}) {
        return this.mgmt.sessionWorkspaceFiles(sessionId, call);
    }

    async canvasWorkspace(sessionId, slot, call = {}) {
        return this.mgmt.canvasWorkspace(sessionId, slot, call);
    }

    async regenerateSession(sessionId, options = {}) {
        return this.mgmt.regenerateSession(sessionId, { ...options, identityAccess: this._identityAccess(options) });
    }

    async getSessionTokensByModel(sessionId) {
        return this.mgmt.getSessionTokensByModel(sessionId);
    }

    async getSessionTreeStats(sessionId) {
        return this.mgmt.getSessionTreeStats(sessionId);
    }

    async getFleetStats(opts) {
        return this.mgmt.getFleetStats(opts);
    }

    async getUserStats(opts) {
        return this.mgmt.getUserStats(opts);
    }

    async getTopEventEmitters(opts) {
        return this.mgmt.getTopEventEmitters(opts);
    }

    /**
     * Read the current user's profile (settings + ghcp key-set flag).
     * The portal supplies `principal` from the auth context per-request;
     * the local host omits it and falls back to the transport's
     * `currentUser` (defaults to LOCAL_DEFAULT_USER_PRINCIPAL).
     */
    async getCurrentUserProfile({ principal } = {}) {
        const resolved = resolveUserPrincipalFor(this, principal);
        return this.mgmt.getUserProfile(resolved);
    }

    /**
     * Replace the current user's profile_settings JSON document.
     */
    async setCurrentUserProfileSettings({ principal, settings } = {}) {
        const resolved = resolveUserPrincipalFor(this, principal);
        const safeSettings = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
        return this.mgmt.setUserProfileSettings(resolved, safeSettings);
    }

    /**
     * Set or clear the per-user GitHub Copilot key. Pass `null` (or an
     * all-whitespace string) to clear the override and revert to the
     * worker's env-supplied default.
     */
    async setCurrentUserGitHubCopilotKey({ principal, key } = {}) {
        const resolved = resolveUserPrincipalFor(this, principal);
        const normalized = typeof key === "string" && key.trim().length > 0 ? key : null;
        return this.mgmt.setUserGitHubCopilotKey(resolved, normalized);
    }

    /**
     * Admin: set or clear the SYSTEM user's GitHub Copilot key (used by
     * ownerless system sessions). The web runtime enforces the admin role
     * before dispatching here; `actor` is recorded for audit.
     */
    async setSystemGitHubCopilotKey({ actor, key } = {}) {
        const resolvedActor = actor && actor.provider && actor.subject
            ? normalizeUserPrincipal(actor)
            : normalizeUserPrincipal(this.currentUser);
        const normalized = typeof key === "string" && key.trim().length > 0 ? key : null;
        return this.mgmt.setSystemGitHubCopilotKey(resolvedActor, normalized);
    }

    async getSystemGitHubCopilotKeyStatus() {
        return this.mgmt.getSystemGitHubCopilotKeyStatus();
    }

    async getSessionSkillUsage(sessionId, opts) {
        return this.mgmt.getSessionSkillUsage(sessionId, opts);
    }

    async getSessionTreeSkillUsage(sessionId, opts) {
        return this.mgmt.getSessionTreeSkillUsage(sessionId, opts);
    }

    async getFleetSkillUsage(opts) {
        return this.mgmt.getFleetSkillUsage(opts);
    }

    async getFleetRetrievalUsage(opts) {
        return this.mgmt.getFleetRetrievalUsage(opts);
    }

    async getSessionRetrievalUsage(sessionId, opts) {
        return this.mgmt.getSessionRetrievalUsage(sessionId, opts);
    }

    async getSessionTreeRetrievalUsage(sessionId, opts) {
        return this.mgmt.getSessionTreeRetrievalUsage(sessionId, opts);
    }

    async getSessionGraphNodeUsage(sessionId, opts) {
        return this.mgmt.getSessionGraphNodeUsage(sessionId, opts);
    }

    async getSessionGraphEdgeSearchUsage(sessionId, opts) {
        return this.mgmt.getSessionGraphEdgeSearchUsage(sessionId, opts);
    }

    async getSessionGraphSearches(sessionId, limit) {
        return this.mgmt.getSessionGraphSearches(sessionId, limit);
    }

    async getFleetGraphNodeUsage(opts) {
        return this.mgmt.getFleetGraphNodeUsage(opts);
    }

    async getSessionFactsStats(sessionId) {
        return this.mgmt.getSessionFactsStats(sessionId);
    }

    async getSessionTreeFactsStats(sessionId) {
        return this.mgmt.getSessionTreeFactsStats(sessionId);
    }

    async getSharedFactsStats() {
        return this.mgmt.getSharedFactsStats();
    }

    async getFactsTombstoneStats(opts) {
        return this.mgmt.getFactsTombstoneStats(opts);
    }

    // ─── Facts data-plane ────────────────────────────────────────────
    async factsCapabilities() {
        return this.mgmt.factsCapabilities();
    }

    async readFacts(query, roleOpts) {
        return this.mgmt.readFacts(query || {}, roleOpts);
    }

    async storeFact(input) {
        return this.mgmt.storeFact(input);
    }

    async deleteFactRecord(input) {
        return this.mgmt.deleteFact(input || {});
    }

    async searchFacts(query, opts, roleOpts) {
        return this.mgmt.searchFacts(query, opts, roleOpts);
    }

    async similarFacts(scopeKey, opts, roleOpts) {
        return this.mgmt.similarFacts(scopeKey, opts, roleOpts);
    }

    async getFactsEmbedderStatus() {
        return this.mgmt.getEmbedderStatus();
    }

    async startFactsEmbedder(opts) {
        return this.mgmt.startEmbedder(opts);
    }

    async stopFactsEmbedder(reason) {
        return this.mgmt.stopEmbedder(reason);
    }

    async forcePurgeFacts(input) {
        return this.mgmt.forcePurgeFacts(input || {});
    }

    // ─── Graph data-plane ────────────────────────────────────────────
    async searchGraphNodes(query) {
        return this.mgmt.searchGraphNodes(query || {});
    }

    async searchGraphEdges(query) {
        return this.mgmt.searchGraphEdges(query || {});
    }

    async graphNeighbourhood(nodeKey, depth, opts) {
        return this.mgmt.graphNeighbourhood(nodeKey, depth, opts);
    }

    async upsertGraphNode(input) {
        return this.mgmt.upsertGraphNode(input);
    }

    async upsertGraphEdge(input) {
        return this.mgmt.upsertGraphEdge(input);
    }

    async deleteGraphNode(nodeKey, opts) {
        return this.mgmt.deleteGraphNode(nodeKey, opts);
    }

    async deleteGraphEdge(fromKey, toKey, predicateKey, opts) {
        return this.mgmt.deleteGraphEdge(fromKey, toKey, predicateKey, opts);
    }

    async graphStats(opts) {
        return this.mgmt.graphStats(opts);
    }

    async listGraphNamespaces(query) {
        return this.mgmt.listGraphNamespaces(query);
    }

    async getGraphNamespace(namespace) {
        return this.mgmt.getGraphNamespace(namespace);
    }

    async upsertGraphNamespace(input) {
        return this.mgmt.upsertGraphNamespace(input);
    }

    async deleteGraphNamespace(namespace) {
        return this.mgmt.deleteGraphNamespace(namespace);
    }

    async pruneDeletedSummaries(olderThan) {
        return this.mgmt.pruneDeletedSummaries(olderThan);
    }

    async getExecutionHistory(sessionId, executionId) {
        return this.mgmt.getExecutionHistory(sessionId, executionId);
    }

    async assertSessionModelCreatable({ model, owner } = {}) {
        // Compatibility method retained for callers/tests. It deliberately
        // does not resolve, default, or substitute a model: PilotSwarmClient
        // is the trusted authority that joins provider scope, credentials and
        // defaults, then stamps the exact model before orchestration starts.
        return model || null;
    }

    /**
     * The identities this host's user may bind a new session to, from the management client's sealed bind rule (the
     * create checks again). Passed through unchanged for the Identity picker.
     */
    async listBindableIdentities() {
        if (!this.mgmt || typeof this.mgmt.listBindableIdentities !== "function") throw new Error("NodeSdkTransport is not started");
        const user = this.currentUser;
        const principal = user?.provider && user?.subject ? { provider: user.provider, subject: user.subject } : null;
        return this.mgmt.listBindableIdentities(principal);
    }

    getAdminContributionRegistry() {
        return this.mgmt?.getAdminContributionRegistry?.() ?? null;
    }

    async createSession({ model, reasoningEffort, contextTier, owner, groupId, visibility, workspace, toolsSandbox, identityId, identityBindContext } = {}) {
        // PilotSwarmClient.createSession resolves and persists ToolsSandbox atomically in one CMS transaction.
        const session = await this.client.createSession({
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(contextTier ? { contextTier } : {}),
            ...(owner ? { owner } : {}),
            ...(groupId ? { groupId } : {}),
            ...(visibility ? { visibility } : {}),
            ...(workspace != null ? { workspace } : {}),
            ...(toolsSandbox !== undefined ? { toolsSandbox } : {}),
            ...(identityId !== undefined ? { identityId } : {}),
            ...(identityBindContext ? { identityBindContext } : {}),
        });
        this.sessionHandles.set(session.sessionId, session);
        // If the follow-up view read fails transiently, fall back to the pinned
        // toolsSandbox already returned on the created session handle rather than null.
        const created = await this.mgmt.getSession(session.sessionId).catch(() => null);
        return {
            sessionId: session.sessionId,
            model: created?.model || null,
            reasoningEffort: created?.reasoningEffort || reasoningEffort || undefined,
            contextTier: created?.contextTier || contextTier || undefined,
            toolsSandbox: created?.toolsSandbox ?? session.toolsSandbox ?? null,
            ...identityFieldsOf(created),
        };
    }

    async createSessionForAgent(agentName, { sessionId, model, reasoningEffort, contextTier, toolNames, title, splash, splashMobile, initialPrompt, owner, isAdmin, groupId, visibility, workspace, toolsSandbox, identityId, identityBindContext } = {}) {
        // Registry (package) agents are not in the static baked allowlist —
        // resolve the union, enforce user-scope ownership, then delegate the
        // CANONICAL catalog name (the client's allowlist and the CMS row use
        // exact names; only the worker resolver is fuzzy).
        const canonicalName = await this._authorizePackageAgentCreate(agentName, owner ?? null, isAdmin ?? false);
        const session = await this.client.createSessionForAgent(canonicalName, {
            ...(sessionId ? { sessionId } : {}),
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(contextTier ? { contextTier } : {}),
            ...(Array.isArray(toolNames) && toolNames.length > 0 ? { toolNames } : {}),
            ...(title ? { title } : {}),
            ...(splash ? { splash } : {}),
            ...(splashMobile ? { splashMobile } : {}),
            ...(initialPrompt ? { initialPrompt } : {}),
            ...(owner ? { owner } : {}),
            ...(groupId ? { groupId } : {}),
            ...(visibility ? { visibility } : {}),
            ...(workspace != null ? { workspace } : {}),
            ...(toolsSandbox !== undefined ? { toolsSandbox } : {}),
            ...(identityId !== undefined ? { identityId } : {}),
            ...(identityBindContext ? { identityBindContext } : {}),
        });
        this.sessionHandles.set(session.sessionId, session);
        const created = await this.mgmt.getSession(session.sessionId).catch(() => null);
        return {
            sessionId: session.sessionId,
            model: created?.model || null,
            reasoningEffort: created?.reasoningEffort || reasoningEffort || undefined,
            agentName,
            toolsSandbox: created?.toolsSandbox ?? session.toolsSandbox ?? null,
            ...(created?.identityMode === "user" ? { identityMode: "user" } : {}),
            ...identityFieldsOf(created),
        };
    }

    /**
     * The copy a create of `agentName` would start for this viewer, as an eligibility key: the baked (deployment)
     * agent, else the viewer's own or a shared package copy. Null when the viewer can start none, so a hidden copy reads
     * like an unknown one.
     */
    async runAsMeCopyKey(agentName, owner, isAdmin) {
        const normalized = normalizeAgentName(agentName);
        const baked = this.creatableAgents.find((agent) => normalizeAgentName(agent.name) === normalized);
        if (baked) return runAsMeCopyKey({ name: baked.name });
        const registry = await this._listRegistryCreatableAgents(owner ?? null, Boolean(isAdmin));
        const match = registry.find((entry) => normalizeAgentName(entry.name) === normalized);
        return match?.packageId ? runAsMeCopyKey({ name: match.name, packageId: match.packageId }) : null;
    }

    /** Whether every live worker runs the owner-bound agent check (fails closed when the registry cannot be read). */
    async runAsMeWorkerFence() {
        try {
            return runAsMeWorkerFence(await this.mgmt.listWorkers(), { now: new Date() });
        } catch (error) {
            console.warn(`[transport] worker registry unavailable for the owner-bound fence: ${error?.message || error}`);
            return { ok: false, reason: "The worker registry cannot be read, so this identity cannot be checked.", blockingWorkers: [] };
        }
    }

    /** The owner-bound eligibility snapshot the workers published, or null (read it fail-closed). */
    async readRunAsMeEligibility() {
        if (typeof this.mgmt?.readRunAsMeEligibility !== "function") return null;
        return this.mgmt.readRunAsMeEligibility();
    }


    getSessionCreationPolicy() {
        return this.sessionPolicy;
    }

    async sendMessage(sessionId, prompt, options = {}) {
        await this._assertIdentityContact(sessionId, options, "sendMessage", { sharedWrite: true });
        const session = await this.mgmt.getSession(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId.slice(0, 8)} was not found.`);
        }
        if (isRetiredSessionOrchestrationVersion(session.orchestrationVersion)) {
            throw retiredSessionOrchestrationError(session.orchestrationVersion, {
                sessionId,
                operation: "sendMessage",
            });
        }
        if (session.status === "failed" || session.status === "cancelled" || session.orchestrationStatus === "Failed") {
            throw new Error(buildTerminalSendError(sessionId, session));
        }
        if (
            (session.status === "completed" || session.status === "cancelled")
            && session.parentSessionId
            && !session.isSystem
            && !session.cronActive
            && !session.cronInterval
        ) {
            throw new Error(buildTerminalSendError(sessionId, session));
        }
        if (this.mode === "remote" && isTerminalOrchestrationStatus(session.orchestrationStatus)) {
            throw new Error(buildTerminalSendError(sessionId, session));
        }

        const sendOptions = {
            ...(options?.clientMessageIds && Array.isArray(options.clientMessageIds) && options.clientMessageIds.length > 0
                ? { clientMessageIds: options.clientMessageIds }
                : {}),
            // Server-stamped sender identity (security model) — set by the
            // portal runtime from the validated auth context.
            ...(options?.sender && typeof options.sender === "object" ? { sender: options.sender } : {}),
        };

        // Image attachments: clients send bare filenames; every other field is
        // resolved from artifact metadata here at the API edge. A bad ref
        // rejects the WHOLE send — a message must never go out half-attached.
        if (Array.isArray(options?.attachments) && options.attachments.length > 0) {
            const resolved = await this.resolveImageAttachmentRefs(sessionId, options.attachments);
            if (resolved.length > 0) sendOptions.attachments = resolved;
        }

        if (options?.enqueueOnly) {
            // enqueueOnly originally routed through mgmt.sendMessage to skip
            // the wait-for-result polling, but PilotSwarmSession.send is
            // already fire-and-forget. Routing through the session handle
            // ensures _ensureOrchestrationAndSend starts the orchestration
            // on the very first message — mgmt.sendMessage only enqueues
            // and would silently produce orphan queue messages for fresh
            // sessions.
            const sessionHandleEnqueue = await this.getSessionHandle(sessionId, options);
            await sessionHandleEnqueue.send(prompt, sendOptions);
            return;
        }

        // IMPORTANT: do NOT silently fall back to mgmt.sendMessage on transient
        // errors. mgmt.sendMessage only enqueues onto the durable messages
        // queue — it never starts the orchestration. If sessionHandle.send
        // fails (for example startOrchestrationVersioned threw transiently),
        // falling back to a pure enqueue produces an "orphan queue message"
        // that duroxide-pg eventually drops, leaving the CMS row in `running`
        // state with `orchestration_id = NULL` and the UI stuck on
        // "Working…" forever. Propagate the error so the caller can retry
        // through the full sessionHandle.send path that owns the start.
        const sessionHandle = await this.getSessionHandle(sessionId, options);
        await sessionHandle.send(prompt, sendOptions);
    }

    async sendAnswer(sessionId, answer, options = {}) {
        await this.mgmt.sendAnswer(sessionId, answer, { ...options, identityAccess: this._identityAccess(options) });
    }

    async sendSessionEvent(sessionId, eventName, data, options = {}) {
        const sessionHandle = await this.getSessionHandle(sessionId, options);
        // F-FU9-2: the event's own sender is dropped; only the server-stamped one (options.sender) is kept.
        await sessionHandle.sendEvent(eventName, data, options?.sender ? { sender: options.sender } : undefined);
    }

    async getSessionStatus(sessionId) {
        return this.mgmt.getSessionStatus(sessionId);
    }

    async waitForStatusChange(sessionId, afterVersion, timeoutMs) {
        return this.mgmt.waitForStatusChange(sessionId, afterVersion, undefined, timeoutMs);
    }

    async getLatestResponse(sessionId) {
        return this.mgmt.getLatestResponse(sessionId);
    }

    async cancelPendingMessage(sessionId, clientMessageIds, options = {}) {
        const ids = Array.isArray(clientMessageIds)
            ? clientMessageIds.filter((id) => typeof id === "string" && id)
            : [];
        if (ids.length === 0) return;
        await this.mgmt.cancelPendingMessage(sessionId, ids, { identityAccess: this._identityAccess(options) });
    }

    async renameSession(sessionId, title, options = {}) {
        const { viewer = null, isAdmin = false } = options ?? {};
        const identityAccess = this._identityAccess(options);
        await this._assertIdentityContact(sessionId, { identityAccess }, "renameSession");
        // The agent's display titles let a title that itself contains ": "
        // ("Ops: Fleet Watcher: …") keep its whole agent name. Looked up as
        // the caller sees the catalog; with no lookup the prefix before the
        // first ": " is kept, as always.
        let agentTitles = [];
        try {
            const session = await this.mgmt.getSession(sessionId);
            if (session?.agentId) {
                const agents = await this.listCreatableAgents(viewer, Boolean(isAdmin));
                const wanted = normalizeAgentName(session.agentId);
                agentTitles = agents
                    .filter((agent) => normalizeAgentName(agent?.name) === wanted)
                    .map((agent) => agent.title)
                    .filter(Boolean);
            }
        } catch {
            // Best effort: the rename still keeps an agent-id prefix.
        }
        await this.mgmt.renameSession(sessionId, title, { agentTitles, identityAccess });
    }

    async cancelSession(sessionId, options = {}) {
        await this.mgmt.cancelSession(sessionId, undefined, { identityAccess: this._identityAccess(options) });
    }

    async cancelSessionGroup(groupId, reason) {
        await this.mgmt.cancelSessionGroup(groupId, reason);
    }

    async completeSession(sessionId, reason = "Completed by user", options = {}) {
        // The management call refuses a system session (409
        // SYSTEM_SESSION_PROTECTED). Do not wait for the session to finish.
        await this.mgmt.completeSession(sessionId, reason, { wait: false, identityAccess: this._identityAccess(options) });
    }

    async completeSessionGroup(groupId, options = {}) {
        await this.mgmt.completeSessionGroup(groupId, options);
    }

    async deleteSession(sessionId, options = {}) {
        await this.mgmt.deleteSession(sessionId, undefined, { identityAccess: this._identityAccess(options) });
        this.sessionHandles.delete(sessionId);
    }

    async restartSystemSession(agentIdOrSessionId, options) {
        return this.mgmt.restartSystemSession(agentIdOrSessionId, options || {});
    }

    async setSessionModel(sessionId, options = {}) {
        return this.mgmt.setSessionModel(sessionId, options.model, {
            ...("reasoningEffort" in options ? { reasoningEffort: options.reasoningEffort ?? null } : {}),
            ...("contextTier" in options ? { contextTier: options.contextTier ?? null } : {}),
            source: options.source || "ui",
            identityAccess: this._identityAccess(options),
        });
    }

    // Stop and Steer options (reason, timeoutMs, requestId, text, caller)
    // pass through unchanged: a retry must reach the server with the same
    // requestId, and the portal runtime stamps `caller` before this call.
    async stopSessionTurn(sessionId, options = {}) {
        return this.mgmt.stopSessionTurn(sessionId, { ...options, identityAccess: this._identityAccess(options) });
    }

    async steerSessionTurn(sessionId, options = {}) {
        // The portal runtime stamps `caller` from the authenticated request.
        // the host in direct mode adds only its own viewer, so the steering
        // feature resolves for the same person whose features it shows.
        const identityAccess = this._identityAccess(options);
        if (options.caller) return this.mgmt.steerSessionTurn(sessionId, { ...options, identityAccess });
        return this.mgmt.steerSessionTurn(sessionId, { ...options, identityAccess, caller: { viewer: await this._modelProviderViewer() } });
    }

    async deleteSessionGroup(groupId) {
        await this.mgmt.deleteSessionGroup(groupId);
    }

    async listModels(viewer = undefined) {
        const hasExplicitViewer = viewer && typeof viewer === "object"
            && Object.prototype.hasOwnProperty.call(viewer, "principal");
        const resolvedViewer = hasExplicitViewer ? viewer : await this._modelProviderViewer();
        return await this.mgmt.listRuntimeModels(resolvedViewer);
    }

    async listRuntimeDecisionModels(viewer = undefined) {
        const hasExplicitViewer = viewer && typeof viewer === "object"
            && Object.prototype.hasOwnProperty.call(viewer, "principal");
        const resolvedViewer = hasExplicitViewer ? viewer : await this._modelProviderViewer();
        return this.mgmt.listRuntimeDecisionModels(resolvedViewer);
    }

    async _modelProviderViewer() {
        const principal = resolveUserPrincipalFor(this, null);
        const profile = await this.mgmt.getUserProfile(principal).catch(() => null);
        return { principal, isAdmin: Boolean(profile?.isAdmin) };
    }

    async listProviders() {
        return this.mgmt.listProviders(await this._modelProviderViewer());
    }

    async listFeatureFlags() { return this.mgmt.listFeatureFlags(await this._modelProviderViewer()); }
    async getClusterFeatureFlags() { return this.mgmt.getClusterFeatureFlags(await this._modelProviderViewer()); }
    async getMyFeatureFlags() { return this.mgmt.getMyFeatureFlags(await this._modelProviderViewer()); }
    async getUserFeatureFlags(userId) { return this.mgmt.getUserFeatureFlags(await this._modelProviderViewer(), userId); }
    async setClusterFeatureFlag(input) { return this.mgmt.setClusterFeatureFlag(await this._modelProviderViewer(), input); }
    async resetClusterFeatureFlag(input) { return this.mgmt.resetClusterFeatureFlag(await this._modelProviderViewer(), input); }
    async setMyFeatureFlag(input) { return this.mgmt.setMyFeatureFlag(await this._modelProviderViewer(), input); }
    async unsetMyFeatureFlag(input) { return this.mgmt.unsetMyFeatureFlag(await this._modelProviderViewer(), input); }
    async setUserFeatureFlag(userId, input) { return this.mgmt.setUserFeatureFlag(await this._modelProviderViewer(), userId, input); }
    async unsetUserFeatureFlag(userId, input) { return this.mgmt.unsetUserFeatureFlag(await this._modelProviderViewer(), userId, input); }
    async listFeatureFlagChanges(limit) { return this.mgmt.listFeatureFlagChanges(await this._modelProviderViewer(), limit); }
    async listFeatureFlagUsers(query) { return this.mgmt.listFeatureFlagUsers(await this._modelProviderViewer(), query); }

    async getModelDefaults() {
        return this.mgmt.getModelDefaults(await this._modelProviderViewer());
    }

    async createProvider(input) {
        return this.mgmt.createProvider(await this._modelProviderViewer(), input || {});
    }

    async createMyProvider(input) {
        return this.mgmt.createMyProvider(await this._modelProviderViewer(), input || {});
    }

    async updateMyProviderCredential(input) {
        return this.mgmt.updateMyProviderCredential(await this._modelProviderViewer(), input || {});
    }

    /** The cluster summary: totals, a per-day series and the per-model pivot. */
    async getProviderUsageSummary(query = {}) {
        return this.mgmt.getProviderUsageSummary(await this._modelProviderViewer(), query || {});
    }

    /** Rotate a SHARED provider's key. Admin-only, enforced in SQL. */
    async updateSharedProviderCredential(input) {
        return this.mgmt.updateSharedProviderCredential(await this._modelProviderViewer(), input || {});
    }

    async deleteProvider(name) {
        return this.mgmt.deleteProvider(await this._modelProviderViewer(), name);
    }

    async deleteMyProvider(name) {
        return this.mgmt.deleteMyProvider(await this._modelProviderViewer(), name);
    }

    async clearProviderRoutingDependencies(name) {
        return this.mgmt.clearProviderRoutingDependencies(await this._modelProviderViewer(), name);
    }

    async setModelDefault(input) {
        return this.mgmt.setModelDefault(await this._modelProviderViewer(), input || {});
    }

    async setProviderSystemUse(input) {
        return this.mgmt.setProviderSystemUse(await this._modelProviderViewer(), input || {});
    }

    async setSystemModelDefault(input) {
        return this.mgmt.setSystemModelDefault(await this._modelProviderViewer(), input || {});
    }

    async setSystemSessionModel(input) {
        return this.mgmt.setSystemSessionModel(await this._modelProviderViewer(), input || {});
    }

    async clearSystemSessionModel(agentId) {
        return this.mgmt.clearSystemSessionModel(await this._modelProviderViewer(), agentId);
    }

    async listArtifacts(sessionId) {
        if (!this.artifactStore || !sessionId) return [];
        const artifacts = await this.artifactStore.listArtifacts(sessionId);
        return Array.isArray(artifacts)
            ? [...artifacts].sort((left, right) => String(left?.filename || "").localeCompare(String(right?.filename || "")))
            : [];
    }

    async getArtifactMetadata(sessionId, filename) {
        if (!this.artifactStore || !sessionId || !filename) return null;
        if (typeof this.artifactStore.statArtifact === "function") {
            return this.artifactStore.statArtifact(sessionId, filename);
        }
        const artifacts = await this.artifactStore.listArtifacts(sessionId);
        return (artifacts || []).find((artifact) => artifact?.filename === filename) || null;
    }

    /**
     * Copy an artifact across sessions. With `options.expectedSha256` (passed on as given and compared exactly, never
     * trimmed or coerced: only a string can match), the store hashes the source bytes it read and compares them before
     * it writes: a mismatch throws `SHA_MISMATCH` (409), leaves an existing destination as it was, and is never
     * announced on the live plane.
     */
    async copyArtifact(fromSessionId, fromFilename, toSessionId, toFilename, options = undefined) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        // Four arguments unless a digest is asked for, so a store without the option sees the call as before.
        const metadata = options?.expectedSha256 !== undefined
            ? await this.artifactStore.copyArtifact(fromSessionId, fromFilename, toSessionId, toFilename, { expectedSha256: options.expectedSha256 })
            : await this.artifactStore.copyArtifact(fromSessionId, fromFilename, toSessionId, toFilename);
        await this._announceArtifactChange(toSessionId, metadata?.filename || toFilename || fromFilename, metadata?.sha256);
        return metadata;
    }

    async setArtifactPinned(sessionId, filename, pinned) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        return this.artifactStore.setArtifactPinned(sessionId, filename, pinned === true);
    }

    /** Base64 inline read for the MCP surface — JSON-safe, size-guarded. */
    async readArtifactBase64(sessionId, filename, maxBytes) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        const cap = Math.min(Math.max(1, Math.floor(maxBytes || 262144)), 1048576);
        const result = await this.artifactStore.downloadArtifact(sessionId, filename);
        const slice = result.body.subarray(0, cap);
        const { body: _body, ...meta } = result;
        return {
            ...meta,
            base64: slice.toString("base64"),
            truncated: slice.length < result.body.length,
        };
    }

    async deleteArtifact(sessionId, filename) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        const deleted = await this.artifactStore.deleteArtifact(sessionId, filename);
        // RFC 7386: a null member removes the name from the live map, so it never replays in a later snapshot.
        if (deleted !== false) await this._announceArtifactChange(sessionId, path.basename(String(filename || "").trim()), null);
        return deleted;
    }

    async downloadArtifact(sessionId, filename) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        return this.artifactStore.downloadArtifactText(sessionId, filename);
    }

    async downloadArtifactBinary(sessionId, filename) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        return this.artifactStore.downloadArtifact(sessionId, filename);
    }

    /**
     * Read an image off the OS clipboard into a temp file — the Claude Code
     * trick: the Ctrl+V KEYSTROKE reaches the host through stdin, but image
     * bytes never do, so we go around the terminal and ask the OS directly.
     * Returns { path, filename } or null when the clipboard has no image.
     * Never throws for "no image" — only for unexpected tool failures.
     */
    async captureClipboardImage() {
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
        const outPath = path.join(os.tmpdir(), `pilotswarm-paste-${stamp}-${process.pid}.png`);
        const tryRun = (cmd, args, opts = {}) => {
            const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 8000, ...opts });
            return res.status === 0;
        };
        let captured = false;
        if (process.platform === "darwin") {
            // pngpaste when installed (fast, handles more formats)…
            captured = tryRun("pngpaste", [outPath]);
            if (!captured) {
                // …else zero-dependency AppleScript.
                const script = [
                    `set pngData to the clipboard as «class PNGf»`,
                    `set f to open for access POSIX file "${outPath}" with write permission`,
                    `write pngData to f`,
                    `close access f`,
                ].join("\n");
                captured = tryRun("osascript", ["-e", script]);
            }
        } else if (process.platform === "linux") {
            captured = tryRun("sh", ["-c", `wl-paste -t image/png > "${outPath}" 2>/dev/null || xclip -selection clipboard -t image/png -o > "${outPath}" 2>/dev/null`]);
        } else if (process.platform === "win32") {
            const ps = `$img=Get-Clipboard -Format Image; if ($img -eq $null) { exit 1 }; $img.Save('${outPath.replace(/\\/g, "\\\\")}', [System.Drawing.Imaging.ImageFormat]::Png)`;
            captured = tryRun("powershell", ["-NoProfile", "-Command", `Add-Type -AssemblyName System.Drawing,System.Windows.Forms; ${ps}`]);
        }
        const stat = captured ? await fs.promises.stat(outPath).catch(() => null) : null;
        if (!stat || !stat.isFile() || stat.size === 0) {
            await fs.promises.rm(outPath, { force: true }).catch(() => {});
            return null;
        }
        return { path: outPath, filename: path.basename(outPath) };
    }

    async uploadArtifactFromPath(sessionId, filePath) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        const resolvedPath = path.resolve(expandUserPath(filePath));
        if (!resolvedPath) {
            throw new Error("File path cannot be empty.");
        }

        const stat = await fs.promises.stat(resolvedPath).catch(() => null);
        if (!stat) {
            throw new Error(`File not found: ${filePath}`);
        }
        if (!stat.isFile()) {
            throw new Error(`Not a file: ${filePath}`);
        }

        const filename = path.basename(resolvedPath);
        const contentType = guessArtifactContentType(filename);
        let meta;
        if (typeof this.artifactStore.uploadArtifactFromFile === "function") {
            meta = await this.artifactStore.uploadArtifactFromFile(sessionId, filename, resolvedPath, contentType, { source: "user" });
        } else {
            const content = await fs.promises.readFile(resolvedPath);
            meta = await this.artifactStore.uploadArtifact(sessionId, filename, content, contentType);
        }

        return {
            sessionId,
            filename,
            resolvedPath,
            sizeBytes: meta?.sizeBytes ?? stat.size,
            contentType,
            ...(meta?.sha256 ? { sha256: meta.sha256 } : {}),
        };
    }

    /**
     * Resolve client-sent image attachment refs ({filename} only) against the
     * artifact store: existence, image content type, and size/count caps.
     * Throws on the first invalid ref — the whole send is rejected rather than
     * silently trimming what the operator attached.
     */
    async resolveImageAttachmentRefs(sessionId, attachments) {
        const reject = (message) => {
            const error = new Error(message);
            error.code = "INVALID_ATTACHMENT";
            throw error;
        };
        if (!this.artifactStore) {
            reject("Image attachments require an artifact store, which is not available for this transport.");
        }
        if (attachments.length > ATTACHMENTS_MAX_COUNT) {
            reject(`Too many image attachments (${attachments.length}); the limit is ${ATTACHMENTS_MAX_COUNT} per message.`);
        }
        const resolved = [];
        let totalBytes = 0;
        for (const entry of attachments) {
            const filename = path.basename(String(entry?.filename || "").trim());
            if (!filename) {
                reject("Each attachment must carry a non-empty filename.");
            }
            const meta = await this.artifactStore.statArtifact(sessionId, filename);
            if (!meta) {
                reject(`Attachment '${filename}' is not an artifact of this session — upload it first.`);
            }
            const contentType = String(meta.contentType || "").toLowerCase();
            if (!IMAGE_ATTACHMENT_CONTENT_TYPES.has(contentType)) {
                reject(
                    `Attachment '${filename}' has content type '${contentType || "unknown"}' — `
                    + `only ${[...IMAGE_ATTACHMENT_CONTENT_TYPES].join(", ")} can be attached to a message.`,
                );
            }
            const sizeBytes = Number(meta.sizeBytes) || 0;
            if (sizeBytes <= 0 || sizeBytes > ATTACHMENT_MAX_BYTES) {
                reject(`Attachment '${filename}' is ${sizeBytes} bytes; the per-image limit is ${ATTACHMENT_MAX_BYTES}.`);
            }
            totalBytes += sizeBytes;
            if (totalBytes > ATTACHMENTS_MAX_TOTAL_BYTES) {
                reject(`Attachments exceed the ${ATTACHMENTS_MAX_TOTAL_BYTES}-byte total limit for one message.`);
            }
            resolved.push({ filename, contentType, sizeBytes });
        }
        return resolved;
    }

    async uploadArtifactContent(sessionId, filename, content, contentType = guessArtifactContentType(filename), contentEncoding = null, ifAbsent = false) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        const safeSessionId = String(sessionId || "").trim();
        const safeFilename = path.basename(String(filename || "").trim());
        let safeContent;
        if (!safeSessionId) {
            throw new Error("Session id is required for artifact upload.");
        }
        if (!safeFilename) {
            throw new Error("Filename is required for artifact upload.");
        }

        if (contentEncoding === "base64") {
            safeContent = Buffer.from(String(content || ""), "base64");
        } else if (Buffer.isBuffer(content)) {
            safeContent = content;
        } else if (content instanceof Uint8Array) {
            safeContent = Buffer.from(content);
        } else {
            safeContent = typeof content === "string" ? content : String(content || "");
        }

        const stored = await this.artifactStore.uploadArtifact(
            safeSessionId,
            safeFilename,
            safeContent,
            contentType || guessArtifactContentType(safeFilename),
            { ifAbsent: ifAbsent === true },
        );
        await this._announceArtifactChange(
            safeSessionId,
            stored?.filename || safeFilename,
            stored?.sha256 || crypto.createHash("sha256").update(safeContent).digest("hex"),
        );

        return {
            sessionId: safeSessionId,
            filename: safeFilename,
            resolvedPath: safeFilename,
            sizeBytes: Buffer.isBuffer(safeContent)
                ? safeContent.length
                : Buffer.byteLength(safeContent, "utf8"),
            contentType: contentType || guessArtifactContentType(safeFilename),
        };
    }

    getArtifactExportDirectory() {
        return EXPORTS_DIR;
    }

    /**
     * Tell live viewers (canvas pages that watch the session's artifacts) that a file changed: the "artifacts" live
     * topic holds `{ [filename]: sha256 }`, and `sha256: null` removes a deleted file's name (RFC 7386). Best effort:
     * the write already succeeded. A refusal at the live row's size cap is logged. A canvas slot's document and an
     * owner-only artifact are never announced.
     */
    async _announceArtifactChange(sessionId, filename, sha256) {
        if (!sessionId || !filename) return;
        if (sha256 !== null && (typeof sha256 !== "string" || !sha256)) return;
        if (isOwnerOnlyArtifact(filename) || isReservedCanvasArtifact(filename)) return;
        try {
            const catalog = this.mgmt?._sharedClientStorage?.()?.catalog;
            if (typeof catalog?.publishLive !== "function") return;
            const res = await catalog.publishLive(sessionId, "artifacts", { patch: { [filename]: sha256 } }, "artifact-store");
            if (res?.refused === true) {
                console.warn(`[artifact-live] live_state cap reached for session ${sessionId} (${res.currentSizeBytes ?? "unknown"} bytes); skipped '${filename}'`);
            }
        } catch {
            // The live plane is a hint; the artifact is stored.
        }
    }

    async saveArtifactDownload(sessionId, filename) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }

        const content = await this.artifactStore.downloadArtifact(sessionId, filename);
        const sessionDir = path.join(EXPORTS_DIR, String(sessionId || "").slice(0, 8));
        const localPath = path.join(sessionDir, sanitizeArtifactFilename(filename));
        await fs.promises.mkdir(sessionDir, { recursive: true });
        await fs.promises.writeFile(localPath, content.body);
        return {
            localPath,
        };
    }

    async exportExecutionHistory(sessionId) {
        if (!this.artifactStore) {
            throw new Error("Artifact store is not available for this transport.");
        }
        const shortId = String(sessionId || "").slice(0, 8);
        const [history, stats] = await Promise.all([
            this.mgmt.getExecutionHistory(sessionId),
            this.mgmt.getOrchestrationStats(sessionId),
        ]);
        const sessionInfo = await this.mgmt.getSession(sessionId).catch(() => null);
        const exportData = {
            exportedAt: new Date().toISOString(),
            sessionId,
            title: sessionInfo?.title || null,
            agentId: sessionInfo?.agentId || null,
            model: sessionInfo?.model || null,
            orchestrationStats: stats || null,
            eventCount: history?.length || 0,
            events: (history || []).map((e) => {
                const evt = { ...e };
                if (evt.data) {
                    try { evt.data = JSON.parse(evt.data); } catch { /* keep raw */ }
                }
                return evt;
            }),
        };
        const filename = `execution-history-${shortId}-${Date.now()}.json`;
        const content = JSON.stringify(exportData, null, 2);
        await this.artifactStore.uploadArtifact(sessionId, filename, content, guessArtifactContentType(filename));
        return {
            sessionId,
            filename,
            artifactLink: artifactUri(sessionId, filename),
            sizeBytes: Buffer.byteLength(content, "utf8"),
        };
    }

    async openPathInDefaultApp(targetPath) {
        const resolvedPath = path.resolve(expandUserPath(targetPath));
        if (!resolvedPath) {
            throw new Error("File path cannot be empty.");
        }
        const stat = await fs.promises.stat(resolvedPath).catch(() => null);
        if (!stat || !stat.isFile()) {
            throw new Error(`File not found: ${targetPath}`);
        }

        if (process.platform === "darwin") {
            await spawnDetached("open", [resolvedPath]);
        } else if (process.platform === "win32") {
            await spawnDetached("cmd", ["/c", "start", "", resolvedPath]);
        } else {
            await spawnDetached("xdg-open", [resolvedPath]);
        }

        return { localPath: resolvedPath };
    }

    async openUrlInDefaultBrowser(targetUrl) {
        const href = String(targetUrl || "").trim();
        if (!href) {
            throw new Error("URL cannot be empty.");
        }

        let parsedUrl;
        try {
            parsedUrl = new URL(href);
        } catch {
            throw new Error(`Invalid URL: ${targetUrl}`);
        }

        if (!/^https?:$/i.test(parsedUrl.protocol)) {
            throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`);
        }

        if (process.platform === "darwin") {
            await spawnDetached("open", [parsedUrl.toString()]);
        } else if (process.platform === "win32") {
            await spawnDetached("cmd", ["/c", "start", "", parsedUrl.toString()]);
        } else {
            await spawnDetached("xdg-open", [parsedUrl.toString()]);
        }

        return { url: parsedUrl.toString() };
    }

    getModelsByProvider() {
        return this.mgmt.getModelsByProvider();
    }

    getDefaultModel() {
        return this.mgmt.getDefaultModel();
    }

    async getSessionEvents(sessionId, afterSeq, limit, eventTypes) {
        return this.mgmt.getSessionEvents(sessionId, afterSeq, limit, eventTypes);
    }

    async getSessionEventsBefore(sessionId, beforeSeq, limit, eventTypes) {
        if (typeof this.mgmt.getSessionEventsBefore !== "function") return [];
        return this.mgmt.getSessionEventsBefore(sessionId, beforeSeq, limit, eventTypes);
    }

    async getCanvasLive(sessionId) {
        if (typeof this.mgmt.getCanvasLive !== "function") return [];
        return this.mgmt.getCanvasLive(sessionId);
    }

    async getLive(sessionId, topics) {
        if (typeof this.mgmt.getLive !== "function") return [];
        return this.mgmt.getLive(sessionId, topics);
    }

    // The canvas KV store. The portal runtime hands a resolved principal
    // (door 1); the local host has no canvas surface and never calls these.
    async readCanvasKv(sessionId, slot, principal, query = {}) {
        return this.mgmt.readCanvasKv(sessionId, slot, principal, query);
    }

    async writeCanvasKv(sessionId, slot, principal, ops) {
        return this.mgmt.writeCanvasKv(sessionId, slot, principal, ops);
    }

    async readCanvasKvForLink(sessionId, slot, query = {}) {
        return this.mgmt.readCanvasKvForLink(sessionId, slot, query);
    }

    async setCanvasKvAccess(sessionId, slot, access) {
        return this.mgmt.setCanvasKvAccess(sessionId, slot, access);
    }

    async getCanvasShareLink(sessionId, slot) {
        if (typeof this.mgmt.getCanvasShareLink !== "function") return { exists: false };
        return this.mgmt.getCanvasShareLink(sessionId, slot);
    }

    async resetCanvasShareLink(sessionId, slot, createdBy) {
        if (typeof this.mgmt.resetCanvasShareLink !== "function") throw new Error("canvas share links unavailable");
        return this.mgmt.resetCanvasShareLink(sessionId, slot, createdBy);
    }

    async resolveCanvasShareTokenHash(tokenHash) {
        if (typeof this.mgmt.resolveCanvasShareTokenHash !== "function") return null;
        return this.mgmt.resolveCanvasShareTokenHash(tokenHash);
    }

    async removeCanvasShareLink(sessionId, slot) {
        if (typeof this.mgmt.removeCanvasShareLink !== "function") return { removed: false };
        return this.mgmt.removeCanvasShareLink(sessionId, slot);
    }

    emitLogEntry(entry) {
        if (!this._logBatch) this._logBatch = [];
        this._logBatch.push(entry);
        if (!this._logBatchTimer) {
            this._logBatchTimer = setTimeout(() => {
                const batch = this._logBatch;
                this._logBatch = [];
                this._logBatchTimer = null;
                for (const handler of this.logSubscribers) {
                    try {
                        handler(batch);
                    } catch {}
                }
            }, 250);
        }
    }

    scheduleLogRestart() {
        if (this.logRestartTimer || this.logSubscribers.size === 0) return;
        this.logRestartTimer = setTimeout(() => {
            this.logRestartTimer = null;
            if (this.logSubscribers.size > 0) {
                this.startLogProcess();
            }
        }, 5000);
    }

    emitSyntheticLogMessage(message, level = "info", podName = "k8s") {
        this.logEntryCounter += 1;
        this.emitLogEntry(buildSyntheticLogEntry({
            message,
            level,
            podName,
            counter: this.logEntryCounter,
        }));
    }

    async listPodsFromKubeApi(config, labelSelector) {
        const params = new URLSearchParams();
        if (labelSelector) params.set("labelSelector", labelSelector);
        const pathName = `/api/v1/namespaces/${encodeURIComponent(config.namespace)}/pods${params.size > 0 ? `?${params.toString()}` : ""}`;

        return await new Promise((resolve, reject) => {
            const req = https.request({
                method: "GET",
                hostname: config.host,
                port: config.port,
                path: pathName,
                ca: config.ca,
                headers: {
                    Authorization: `Bearer ${config.token}`,
                    Accept: "application/json",
                },
            }, (res) => {
                let body = "";
                res.setEncoding("utf8");
                res.on("data", (chunk) => {
                    body += chunk;
                });
                res.on("end", () => {
                    if ((res.statusCode || 0) >= 400) {
                        reject(new Error(
                            `Kubernetes API pod list failed (${res.statusCode}): ${trimLogText(body || res.statusMessage || "unknown error")}`,
                        ));
                        return;
                    }
                    try {
                        const payload = JSON.parse(body || "{}");
                        const items = Array.isArray(payload?.items) ? payload.items : [];
                        resolve(items
                            .map((item) => ({
                                name: String(item?.metadata?.name || "").trim(),
                                containers: (Array.isArray(item?.spec?.containers) ? item.spec.containers : [])
                                    .map((container) => String(container?.name || "").trim())
                                    .filter(Boolean),
                            }))
                            .filter((pod) => pod.name));
                    } catch (error) {
                        reject(error);
                    }
                });
            });

            req.on("error", reject);
            req.end();
        });
    }

    streamPodLogsFromKubeApi(config, podName, handle, options = {}) {
        const params = new URLSearchParams({
            follow: "true",
            timestamps: "true",
            tailLines: String(options.tailLines ?? 500),
        });
        // Multi-container pods (sidecars, init containers) reject log reads
        // that don't name a container (400 BadRequest).
        if (options.container) params.set("container", options.container);
        const pathName = `/api/v1/namespaces/${encodeURIComponent(config.namespace)}/pods/${encodeURIComponent(podName)}/log?${params.toString()}`;

        return new Promise((resolve, reject) => {
            let buffer = "";
            let settled = false;
            let response = null;

            const finish = (error = null) => {
                if (settled) return;
                settled = true;

                if (buffer.trim()) {
                    this.logEntryCounter += 1;
                    this.emitLogEntry(buildLogEntry(`[pod/${podName}] ${buffer.trim()}`, this.logEntryCounter));
                    buffer = "";
                }

                if (response) {
                    handle.responses.delete(response);
                }
                handle.requests.delete(request);

                if (error) reject(error);
                else resolve();
            };

            const request = https.request({
                method: "GET",
                hostname: config.host,
                port: config.port,
                path: pathName,
                ca: config.ca,
                headers: {
                    Authorization: `Bearer ${config.token}`,
                    Accept: "*/*",
                },
            }, (res) => {
                response = res;
                handle.responses.add(res);

                if ((res.statusCode || 0) >= 400) {
                    let body = "";
                    res.setEncoding("utf8");
                    res.on("data", (chunk) => {
                        body += chunk;
                    });
                    res.on("end", () => {
                        finish(new Error(
                            `Kubernetes log stream failed for ${podName} (${res.statusCode}): ${trimLogText(body || res.statusMessage || "unknown error")}`,
                        ));
                    });
                    return;
                }

                res.setEncoding("utf8");
                res.on("data", (chunk) => {
                    buffer += chunk;
                    const lines = buffer.split("\n");
                    buffer = lines.pop() || "";
                    for (const line of lines) {
                        if (!line.trim()) continue;
                        this.logEntryCounter += 1;
                        this.emitLogEntry(buildLogEntry(`[pod/${podName}] ${line}`, this.logEntryCounter));
                    }
                });
                res.on("end", () => finish());
                res.on("close", () => finish());
                res.on("error", (error) => finish(error));
            });

            handle.requests.add(request);
            request.on("error", (error) => finish(error));
            request.end();
        });
    }

    startInClusterLogProcess() {
        const config = getInClusterK8sConfig();
        if (!config || this.logTailHandle) return;

        const labelSelector = process.env.K8S_POD_LABEL || "app.kubernetes.io/component=worker";
        const handle = {
            stopped: false,
            requests: new Set(),
            responses: new Set(),
            stop: () => {
                if (handle.stopped) return;
                handle.stopped = true;
                for (const response of handle.responses) {
                    try { response.destroy(); } catch {}
                }
                handle.responses.clear();
                for (const request of handle.requests) {
                    try { request.destroy(); } catch {}
                }
                handle.requests.clear();
            },
        };
        this.logTailHandle = handle;

        this.listPodsFromKubeApi(config, labelSelector)
            .then(async (pods) => {
                if (handle.stopped || this.logTailHandle !== handle) return;
                if (pods.length === 0) {
                    this.emitSyntheticLogMessage(
                        `No pods matched label selector ${JSON.stringify(labelSelector)} in namespace ${config.namespace}.`,
                        "warn",
                    );
                    return;
                }

                // Container selection per pod: explicit K8S_LOG_CONTAINER wins,
                // else the conventional "worker" container when present, else
                // the pod's first container. Single-container pods work either
                // way; multi-container pods 400 without an explicit name.
                const configuredContainer = String(process.env.K8S_LOG_CONTAINER || "").trim();
                const results = await Promise.allSettled(
                    pods.map((pod) => {
                        const container = configuredContainer
                            || (pod.containers.includes("worker") ? "worker" : pod.containers[0]);
                        return this.streamPodLogsFromKubeApi(config, pod.name, handle, container ? { container } : {});
                    }),
                );

                if (handle.stopped || this.logTailHandle !== handle) return;
                for (const result of results) {
                    if (result.status === "fulfilled") continue;
                    this.emitSyntheticLogMessage(result.reason?.message || String(result.reason), "error");
                }
            })
            .catch((error) => {
                if (handle.stopped || this.logTailHandle !== handle) return;
                this.emitSyntheticLogMessage(error?.message || String(error), "error");
            })
            .finally(() => {
                if (this.logTailHandle === handle) {
                    this.logTailHandle = null;
                }
                if (!handle.stopped) {
                    this.scheduleLogRestart();
                }
            });
    }

    startKubectlLogProcess() {
        if (this.logProc) return;

        const config = this.getLogConfig();
        if (!config.available) return;

        const k8sContext = process.env.K8S_CONTEXT || "";
        const k8sNamespace = process.env.K8S_NAMESPACE || "copilot-runtime";
        const k8sPodLabel = process.env.K8S_POD_LABEL || "app.kubernetes.io/component=worker";
        const k8sCtxArgs = k8sContext ? ["--context", k8sContext] : [];
        this.logBuffer = "";
        this.logProc = spawn("kubectl", [
            ...k8sCtxArgs,
            "logs",
            "--follow=true",
            "-n", k8sNamespace,
            "-l", k8sPodLabel,
            "--prefix",
            "--tail=500",
            "--max-log-requests=20",
        ], { stdio: ["ignore", "pipe", "pipe"] });

        this.logProc.stdout.on("data", (chunk) => {
            this.logBuffer += chunk.toString();
            const lines = this.logBuffer.split("\n");
            this.logBuffer = lines.pop() || "";
            for (const line of lines) {
                if (!line.trim()) continue;
                this.logEntryCounter += 1;
                this.emitLogEntry(buildLogEntry(line, this.logEntryCounter));
            }
        });

        this.logProc.stderr.on("data", (chunk) => {
            const text = stripAnsi(chunk.toString()).trim();
            if (!text) return;
            this.emitSyntheticLogMessage(text, "warn", "kubectl");
        });

        this.logProc.on("error", (error) => {
            this.emitSyntheticLogMessage(`kubectl error: ${error.message}`, "error", "kubectl");
        });

        this.logProc.on("exit", (code, signal) => {
            this.logProc = null;
            this.emitSyntheticLogMessage(`kubectl exited (code=${code} signal=${signal})`, "warn", "kubectl");
            this.scheduleLogRestart();
        });
    }

    startLocalLogProcess() {
        const logDir = getLocalLogDir();
        if (!logDir || this.logTailHandle) return;

        const handle = {
            stopped: false,
            files: new Map(),
            interval: null,
            stop: () => {
                if (handle.stopped) return;
                handle.stopped = true;
                if (handle.interval) {
                    clearInterval(handle.interval);
                    handle.interval = null;
                }
                handle.files.clear();
            },
        };
        this.logTailHandle = handle;

        const emitLine = (filePath, line) => {
            const text = String(line || "").trim();
            if (!text) return;
            const pseudoPod = path.basename(filePath, path.extname(filePath));
            this.logEntryCounter += 1;
            this.emitLogEntry(buildLogEntry(`[pod/${pseudoPod}] ${text}`, this.logEntryCounter));
        };

        const refresh = () => {
            if (handle.stopped || this.logTailHandle !== handle) return;
            for (const filePath of listLocalLogFiles(logDir)) {
                let state = handle.files.get(filePath);
                let stats;
                try {
                    stats = fs.statSync(filePath);
                } catch {
                    continue;
                }
                if (!stats.isFile()) continue;

                if (!state) {
                    state = {
                        position: stats.size,
                        inode: stats.ino,
                        buffer: "",
                    };
                    handle.files.set(filePath, state);
                    for (const line of readRecentLogLines(filePath)) {
                        emitLine(filePath, line);
                    }
                    state.position = stats.size;
                    state.inode = stats.ino;
                    continue;
                }

                if (state.inode !== stats.ino || stats.size < state.position) {
                    state.position = 0;
                    state.buffer = "";
                    state.inode = stats.ino;
                }

                if (stats.size <= state.position) continue;

                const chunk = readLogChunk(filePath, state.position, stats.size);
                state.position = stats.size;
                if (!chunk) continue;
                const combined = state.buffer + chunk;
                const lines = combined.split(/\r?\n/u);
                state.buffer = lines.pop() || "";
                for (const line of lines) {
                    emitLine(filePath, line);
                }
            }
        };

        try {
            refresh();
            handle.interval = setInterval(refresh, getLocalLogPollIntervalMs());
            if (typeof handle.interval.unref === "function") {
                handle.interval.unref();
            }
        } catch (error) {
            this.logTailHandle = null;
            handle.stop();
            this.emitSyntheticLogMessage(error?.message || String(error), "error", "local-log");
        }
    }

    startLogProcess() {
        const config = this.getLogConfig();
        if (!config.available || this.logProc || this.logTailHandle) return;

        if (getLocalLogDir()) {
            this.startLocalLogProcess();
            return;
        }

        if (hasInClusterK8sAccess()) {
            this.startInClusterLogProcess();
            return;
        }

        this.startKubectlLogProcess();
    }

    startLogTail(handler) {
        if (typeof handler === "function") {
            this.logSubscribers.add(handler);
        }
        this.startLogProcess();

        return () => {
            if (typeof handler === "function") {
                this.logSubscribers.delete(handler);
            }
            if (this.logSubscribers.size === 0) {
                this.stopLogTail().catch(() => {});
            }
        };
    }

    async stopLogTail() {
        if (this._logBatchTimer) {
            clearTimeout(this._logBatchTimer);
            this._logBatchTimer = null;
            this._logBatch = [];
        }
        if (this.logRestartTimer) {
            clearTimeout(this.logRestartTimer);
            this.logRestartTimer = null;
        }
        if (this.logTailHandle) {
            try {
                this.logTailHandle.stop();
            } catch {}
            this.logTailHandle = null;
        }
        if (this.logProc) {
            try {
                this.logProc.kill("SIGKILL");
            } catch {}
            this.logProc = null;
        }
        this.logBuffer = "";
    }

    subscribeSession(sessionId, handler) {
        if (!this.client) return () => {};
        const session = this.sessionHandles.get(sessionId);
        return session ? session.on(event => handler(event)) : this.client.subscribeSessionEvents(sessionId, handler);
    }

    async getSessionHandle(sessionId, options = {}) {
        // A handle sends and enqueues, so a cached one is no authority: an identity session is checked on every use.
        const identityAccess = this._identityAccess(options);
        await this._assertIdentityContact(sessionId, { identityAccess }, "Session handle", { sharedWrite: true });
        if (this.sessionHandles.has(sessionId)) {
            return this.sessionHandles.get(sessionId);
        }
        const session = await this.client.resumeSession(sessionId, { identityAccess });
        this.sessionHandles.set(sessionId, session);
        return session;
    }
}

function createArtifactStore() {
    const sessionStateDir = (process.env.SESSION_STATE_DIR || "").trim() || undefined;
    const artifactDir = (process.env.ARTIFACT_DIR || "").trim() || undefined;

    try {
        const blobStore = createSessionBlobStore(process.env, { sessionStateDir });
        if (blobStore) return blobStore;
    } catch (err) {
        // AZURE_STORAGE_CONNECTION_STRING is set but unparseable
        // (typically a truncated or placeholder value left over in the
        // shell — e.g. "DefaultEndpointsProtocol=https" with no
        // AccountName/AccountKey), or PILOTSWARM_USE_MANAGED_IDENTITY=1
        // is set without AZURE_STORAGE_ACCOUNT_URL. Halt with an
        // actionable error instead of silently falling back to disk:
        // silent fallback would mask blob-storage misconfiguration in
        // production.
        const reason = err?.message || String(err);
        throw new Error(
            `Azure Blob Storage is configured but cannot be initialized (reason: ${reason}). ` +
            `Either fix the configuration or unset AZURE_STORAGE_CONNECTION_STRING / PILOTSWARM_BLOB_USE_MANAGED_IDENTITY / PILOTSWARM_USE_MANAGED_IDENTITY / AZURE_STORAGE_ACCOUNT_URL to fall back to the local filesystem artifact store.`,
        );
    }

    return new FilesystemArtifactStore(artifactDir);
}
