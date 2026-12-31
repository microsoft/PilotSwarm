/**
 * ToolsSandboxProvider contract, portable selection/profile/call/workspace
 * types, RFC 8785 canonical input hashing, and validation helpers.
 *
 * PilotSwarm defines who may run tools, which authorized folders they may see,
 * and when access ends. Host applications supply concrete managed providers
 * via worker.registerToolsSandboxProvider(provider). No host-specific backend
 * fields belong in this module.
 */
import type { ExtensionStorage } from "./extension-storage.js";
import crypto from "node:crypto";
import path from "node:path";
import type { AdminScope } from "../api/src/admin-scope.js";
import type { Operation } from "../api/index.js";
import type { PilotSwarmClient } from "./client.js";
import type {
    ManagedSessionConfig,
    SessionOwnerInfo,
    SessionWorkspace,
    WorkspaceAttachRequest,
    WorkspaceProvider,
    WorkspaceReleaseRequest,
} from "./types.js";

// ─── Selection & Compute State ───────────────────────────────────────────────

export const NULL_TOOLS_SANDBOX_PROVIDER_ID = "null" as const;

export type ToolsSandboxSelection =
    | { kind: "null" }
    | { kind: "dedicated"; profileId: string }
    | { kind: "shared"; sandboxId: string };

export const DEFAULT_TOOLS_SANDBOX_SELECTION: Readonly<{ kind: "null" }> = Object.freeze({ kind: "null" });

export const TOOLS_SANDBOX_COMPUTE_STATES = Object.freeze([
    "preparing",
    "stopped",
    "starting",
    "running",
    "stopping",
    "deleting",
    "deleted",
] as const);

export type ToolsSandboxComputeState = (typeof TOOLS_SANDBOX_COMPUTE_STATES)[number];

type SessionOptions = NonNullable<Parameters<PilotSwarmClient["createSession"]>[0]>;
export type CreateSessionWithTools = SessionOptions & {
    toolsSandbox?: ToolsSandboxSelection;
};

// ─── Declarative Host Administration ─────────────────────────────────────────

export interface AdminContributionPrincipal extends Pick<SessionOwnerInfo, "provider" | "subject"> {
    isAdmin: boolean;
    adminScope: AdminScope;
    roles: readonly string[];
}

export interface AdminContributionOperation extends Operation {
    access: "fleet:admin";
    inputSchema: Readonly<Record<string, unknown>>;
    outputSchema: Readonly<Record<string, unknown>>;
    mutates: boolean;
    authorize(
        principal: AdminContributionPrincipal,
        input: Readonly<Record<string, unknown>>,
    ): Promise<boolean> | boolean;
    handler(
        principal: AdminContributionPrincipal,
        input: Readonly<Record<string, unknown>>,
        signal: AbortSignal,
    ): Promise<unknown>;
}

export interface AdminContributionField {
    key: string;
    label: string;
    kind: "text" | "number" | "boolean" | "select";
    required?: boolean;
    optionsFromOperation?: string;
}

export interface AdminContributionColumn {
    key: string;
    label: string;
    kind: "text" | "badge" | "timestamp" | "count";
}

export interface AdminContributionAction {
    id: string;
    label: string;
    operation: string;
    scope: "section" | "row";
    confirmMessage?: string;
    fields: readonly AdminContributionField[];
}

export interface AdminContributionTable {
    id: string;
    title: string;
    listOperation: string;
    rowKey: string;
    columns: readonly AdminContributionColumn[];
    rowActions: readonly string[];
}

export interface AdminContributionView {
    sectionId: string;
    parentSection: "sandboxes";
    title: string;
    tables: readonly AdminContributionTable[];
    actions: readonly AdminContributionAction[];
}

export interface AdminContribution {
    readonly id: string;
    readonly view: AdminContributionView;
    readonly operations: readonly AdminContributionOperation[];
}

export interface ToolsSandboxHostExtensions {
    readonly toolsSandboxProviders?: readonly ToolsSandboxProvider[];
    readonly adminContributions?: readonly AdminContribution[];
}

// ─── Provider & Acquisition Contract ─────────────────────────────────────────

export type ToolsSandboxMode = "dedicated" | "shared";
export type ToolsSandboxMemberRole = "agent" | "control";

export interface ToolsSandboxProfile {
    profileId: string;
    revision: string;
    label: string;
    accessSummary: string;
    modes: readonly ToolsSandboxMode[];
    available: boolean;
    programs: readonly string[];
    supportsBackground: boolean;
    /** Optional idle compute timeout in seconds; absent or null disables idle compute stop. */
    idleTimeoutSeconds?: number | null;
    /** Optional operator-written text shown to the model in managed sessions describing what this profile provides. */
    agentInstructions?: string;
    /** For people: when to choose this profile. Plain text, at most 300 characters. A changed text needs no new revision. */
    whenToChoose?: string;
    /** For people: what to expect, one point in each line. Plain text, at most 8 lines of 200 characters. */
    whatToExpect?: readonly string[];
    /**
     * Folders that are only in the sandbox, for example `[{ name: "work", path: "/work" }]`. The Workspace tab shows them to the
     * owner, read-only, when the provider has `files`. At most 4. A change needs no new revision.
     */
    ownFolders?: readonly ToolsSandboxOwnFolder[];
}

/** A folder that is only in the sandbox. */
export interface ToolsSandboxOwnFolder {
    /** What the tab calls it. Letters, digits, ".", "_" and "-", at most 64 characters. */
    readonly name: string;
    /** The full path in the sandbox. */
    readonly path: string;
}

export interface ToolsSandboxFilePlace {
    readonly binding: ToolsSandboxBinding;
    readonly folder: ToolsSandboxOwnFolder;
    /** In the folder, with "/" between the parts. "" is the folder itself. It has no "." and no "..". */
    readonly path: string;
    readonly signal: AbortSignal;
}

export interface ToolsSandboxFileEntry {
    readonly kind: "file" | "folder" | "link" | "other";
    readonly size: number;
    /** Milliseconds since 1970. */
    readonly modifiedAt: number;
}

/**
 * Why there is no answer. `bad_name`: a name in this folder cannot be shown, for example because it is not UTF-8. `link`: the path is a link, or a part of it is one. `changing`: the file changed while it was read, twice.
 * `not_running`: the compute stopped meanwhile. `not_supported`: this sandbox cannot do it, for example because its image is too old.
 */
export interface ToolsSandboxFileProblem {
    readonly problem: "not_found" | "not_a_file" | "not_a_folder" | "bad_name" | "link" | "too_large" | "changing" | "not_running" | "not_supported";
}

export interface ToolsSandboxGitAnswer {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
    /** Set in place of a result when Git must not run in this repository. A text for the owner. */
    readonly refused?: string;
}

/**
 * The files in the own folders of a sandbox, for its owner to look at. PilotSwarm checks who asks, the path and the limits, and
 * asks only for a sandbox that runs. The provider only fetches. It must never start compute, and must never follow a link,
 * because only it can see one.
 */
export interface ToolsSandboxFiles {
    /**
     * Optional. Names of workspace roots, at most 4. The files of a session's folders on these roots are in the sandbox, at the same
     * path as without a sandbox, for example the files of a Git clone on its own disk. The Workspace tab then reads them here, and
     * never the folder of the same name on the portal host. It counts for each profile, and PilotSwarm reads it when it registers the provider.
     */
    readonly workspaceRoots?: readonly string[];
    list(at: ToolsSandboxFilePlace): Promise<{ readonly entries: readonly (ToolsSandboxFileEntry & { readonly name: string })[] } | ToolsSandboxFileProblem>;
    stat(at: ToolsSandboxFilePlace): Promise<ToolsSandboxFileEntry | ToolsSandboxFileProblem>;
    read(at: ToolsSandboxFilePlace & { readonly maxBytes: number }): Promise<{ readonly bytes: Uint8Array; readonly modifiedAt: number } | ToolsSandboxFileProblem>;
    /** Optional. Runs Git with exactly these arguments in the folder `path`. PilotSwarm sends only commands that read. */
    git?(at: ToolsSandboxFilePlace & { readonly args: readonly string[]; readonly maxOutputBytes?: number }): Promise<ToolsSandboxGitAnswer | ToolsSandboxFileProblem>;
}

/**
 * Public projection of a `ToolsSandboxProfile` returned by profile list and
 * sandbox detail APIs (management client, Web API, MCP, and agent tools).
 * Never exposes `agentInstructions`, which belong only to the pinned managed
 * sandbox's own prompt.
 */
export type ToolsSandboxPublicProfile = Omit<ToolsSandboxProfile, "agentInstructions"> & {
    /**
     * Why the person who asked cannot use this profile, as a text for that person. Only
     * `listToolsSandboxProfiles` sets it, together with `available: false`. A profile that is
     * unavailable for everyone has none.
     */
    unavailableReason?: string;
};

/**
 * Strip `agentInstructions` from a `ToolsSandboxProfile` for public projections
 * so operator notes reach a model only through its own pinned managed session prompt.
 */
export function toPublicToolsSandboxProfile<T extends Partial<ToolsSandboxProfile>>(
    profile: T,
): Omit<T, "agentInstructions"> {
    const { agentInstructions: _omitted, ...publicFields } = profile;
    return publicFields;
}

export type ToolsSandboxOs = "linux" | "windows";
export type ToolsSandboxToolFamily = "standard" | "codex";

export interface CatalogToolDescriptor {
    readonly name: string;
    readonly description?: string;
    readonly inputSchema?: unknown;
    readonly parameters?: unknown;
    readonly executionClass?: ToolsSandboxExecutionClass;
}

export interface ToolsSandboxCapabilitiesRequest {
    readonly providerId: string;
    readonly profileId: string;
    readonly profileRevision: string;
    readonly allocationId?: string | null;
    readonly toolFamily?: ToolsSandboxToolFamily;
    readonly signal?: AbortSignal;
    readonly sandboxId?: string | null;
    readonly ownerId?: string | null;
    readonly lifetime?: ToolsSandboxMode | null;
}

export interface ToolsSandboxExecutorCapabilities {
    /** Permitted upper bound of tool names the pinned profile executor can run. */
    readonly tools: readonly string[];
    /**
     * Authoritative built-in tool descriptors offered by the provider for the
     * requested `toolFamily` (or single family for single-family providers).
     * Explicit `[]` or omitted (`undefined`) admits zero built-in tools; the
     * Worker never supplies or synthesizes built-in tool definitions.
     */
    readonly builtInTools?: readonly CatalogToolDescriptor[];
    /**
     * Provider-wide stable SHA-256 hex digest over all effective built-in tool
     * families (`{ standard, codex }`) for this profile revision/allocation.
     * Returned consistently both with and without a selected `toolFamily` and
     * stored in `ToolsSandboxProfileSnapshot.builtInFamiliesDigest`.
     */
    readonly builtInToolsDigest?: string | null;
    /**
     * Optional legacy Windows PowerShell-only subset digest (canonical SHA-256 over
     * `{ name, description, inputSchema }` of admitted `powershell`/`read_powershell`/
     * `stop_powershell`/`list_powershell` descriptors) returned on both discovery calls
     * for Windows profiles so legacy pre-catalog snapshots verify with zero extra calls.
     */
    readonly legacyBuiltInToolsDigest?: string | null;
    /**
     * Optional definition source version (e.g. executor image digest or CLI version)
     * recorded alongside capabilities and bound separately on the routing fingerprint.
     */
    readonly builtInToolsVersion?: string | null;
    /**
     * Operating system of the pinned sandbox executor (`"linux"` | `"windows"`).
     * Defaults to `"linux"` when omitted.
     */
    readonly sandboxOs?: ToolsSandboxOs;
    /** MCP server names the pinned profile executor can host inside the sandbox. */
    readonly mcpServers?: readonly string[];
    /**
     * Concrete tool descriptors provided by the pinned sandbox executor for
     * each admitted MCP server. Exposed to the model strictly as dispatcher-
     * proxied managed tools so no MCP server process ever starts on the worker.
     */
    readonly mcpTools?: Readonly<Record<string, readonly CatalogToolDescriptor[]>>;
    /**
     * Agent tools that the pinned sandbox executor itself has. PilotSwarm takes the
     * description, the input fields and the execution class from here, never from a
     * tool of the same name on the worker, and offers a tool only to an agent that
     * lists it. Like `mcpTools`, the names do not belong in `tools`, so a new profile
     * revision can add agent tools to a stopped sandbox. `checkToolsSandboxToolOffer`
     * finds wrong definitions and an offer that is too large.
     */
    readonly agentTools?: readonly CatalogToolDescriptor[];
    /** Whether the pinned profile executor can execute Workflow script states. */
    readonly supportsScripts?: boolean;
    /**
     * Optional provider-reported maximum UTF-8 byte size for `catalog.tools` JSON.
     * Defaults to `DEFAULT_TOOLS_SANDBOX_MAX_CATALOG_BYTES` (12 KiB).
     */
    readonly maxCatalogBytes?: number;
}

/**
 * Pinned profile capabilities snapshot persisted on `tools_sandboxes`
 * so new-allocation repins verify offered tools, script support, mode support,
 * and declared isolation before moving a sandbox to a newer revision.
 */
export interface ToolsSandboxProfileSnapshot {
    readonly revision: string;
    readonly accessSummary: string;
    readonly modes: readonly ToolsSandboxMode[];
    readonly programs: readonly string[];
    readonly supportsBackground: boolean;
    readonly tools?: readonly string[];
    readonly supportsScripts?: boolean;
    /** Optional sandbox OS (`"windows"` when non-Linux); omitted for Linux snapshots to keep legacy snapshots unchanged. */
    readonly sandboxOs?: ToolsSandboxOs;
    /** Optional definition source version recorded alongside the profile snapshot. */
    readonly builtInToolsVersion?: string | null;
    /**
     * Legacy Windows PowerShell-only subset digest from pre-catalog snapshots.
     * Preserved for read/compatibility with existing persisted snapshots; new
     * snapshots record the provider-wide family digest in `builtInFamiliesDigest`.
     */
    readonly builtInToolsDigest?: string;
    /**
     * Provider-wide stable SHA-256 hex digest over all effective built-in tool
     * families (`{ standard, codex }`) from `caps.builtInToolsDigest`. Stored
     * separately from legacy `builtInToolsDigest` (PowerShell subset only) and
     * never computed from a single-family `caps.builtInTools` selection.
     */
    readonly builtInFamiliesDigest?: string;
    readonly agentInstructions?: string;
}

export interface ToolsSandboxBinding {
    sandboxId: string;
    allocationId: string;
    providerId: string;
    profileId: string;
    profileRevision: string;
    ownerId: string;
    lifetime: ToolsSandboxMode;
}

export interface ToolsSandboxFolder {
    name: string;
    sourceRef: string;
    /**
     * null: no lock, several sessions can write at the same time, as on a Worker. A reference: only one of them writes at a
     * time.
     */
    checkoutRef: string | null;
    readOnly: boolean;
    /**
     * Only with `readOnly: true`, for a person's home: the one folder in it that this sandbox can write. The only legal value
     * is `sandboxHomeFolder(providerId)`, for example ".sandbox/aks". The sandbox mounts the home read-only and this subfolder
     * on top of it, writable. A sandbox starts in the subfolder when its working directory is the top of the folder. A
     * provider that cannot mount this must refuse the workspace.
     */
    writableSubfolder?: string;
    required: boolean;
}

export interface ToolsSandboxDirectory {
    folder: string;
    relativePath: string;
}

export interface ToolsSandboxWorkspace {
    workspaceRef: string;
    revision: string;
    folders: readonly ToolsSandboxFolder[];
    workingDirectory: ToolsSandboxDirectory | null;
    /**
     * Optional provider-declared filename glob patterns for host-specific
     * transient entries (such as lingering deleted files) to exclude from
     * portal/canvas listings and Git status. Omitted or empty changes nothing.
     */
    transientEntryPatterns?: readonly string[];
    /**
     * Who holds folders for this Dedicated sandbox: one reference for each folder provider and folder, with the root of its service.
     * PilotSwarm gives each one back with `releaseSandbox` when the sandbox is released. A sandbox provider never gets this field.
     */
    heldBy?: ReadonlyArray<{ workspaceRef: string; root?: string }>;
}

type RecordedCommand = { toolName: string; argumentsCanonical: string | null; outcome?: unknown };

function argumentsOf(call: RecordedCommand): Record<string, unknown> {
    try {
        return JSON.parse(call.argumentsCanonical ?? "{}") ?? {};
    } catch {
        return {}; // Kept without its arguments.
    }
}

/** The shell of a command, which the shell tools take as their `shellId`. The tool names it at the end of its text. */
export function shellIdOf(call: RecordedCommand): string | undefined {
    const result = (call.outcome as { result?: any } | null | undefined)?.result;
    const text = typeof result === "string" ? result : result?.textResultForLlm;
    const shell = result?.shellId ?? result?.structuredContent?.shellId ?? argumentsOf(call).shellId
        ?? (typeof text === "string" ? [...text.matchAll(/\bshellId: ([\w.-]+)/g)].at(-1)?.[1] : undefined);
    return shell === undefined ? undefined : String(shell);
}

/** What the agent wrote about the command, if it did. */
export function descriptionOfCommand(call: RecordedCommand): string | undefined {
    const { description } = argumentsOf(call);
    return typeof description === "string" && description ? description.slice(0, 80) : undefined;
}

/** How a person or an agent finds a background command again: its tool, its shell, and what the agent wrote about it. */
export function describeBackgroundCommand(call: RecordedCommand): string {
    const description = descriptionOfCommand(call);
    const shell = shellIdOf(call);
    return `${call.toolName}${shell === undefined ? "" : ` ${shell}`}${description === undefined ? "" : ` ("${description}")`}`;
}

/** Why a session with its own sandbox cannot change its folders now, or null. */
export function foldersBusyMessage(commands: readonly string[]): string | null {
    if (commands.length === 0) return null;
    return `the change restarts the sandbox, and ${commands.length} background command(s) still run in it: ${commands.join(", ")}`;
}

/** What the portal says while the running pod has other folders than the session. Only a command of the agent restarts it. */
export const OLD_SANDBOX_FOLDERS_MESSAGE = "The sandbox still has the old folders. It gets the new ones with the next command of the agent, so ask the agent to run one.";

export const SHARED_SANDBOX_FOLDERS_MESSAGE = "A Shared sandbox keeps its folders. For work in a repository, use a Dedicated sandbox.";

export interface ToolsSandboxMemberIdentity {
    sessionId: string;
    lifetimeId: string;
}

export interface ToolsSandboxMember extends ToolsSandboxMemberIdentity {
    role: ToolsSandboxMemberRole;
    leaseEpoch: number;
}

export interface ToolsSandboxCatalogTool {
    readonly name: string;
    readonly inputSchema: unknown;
}

export interface ToolsSandboxCatalog {
    ref: string;
    digest: string;
    readonly tools?: readonly ToolsSandboxCatalogTool[];
}

export type ToolsSandboxAcquireIntent = "invoke" | "reconcile";

export interface ToolsSandboxAcquireRequest {
    binding: ToolsSandboxBinding | null;
    member: ToolsSandboxMember;
    workspace?: ToolsSandboxWorkspace;
    catalog: ToolsSandboxCatalog;
    /**
     * `"invoke"` (default): authenticate, fence epoch, verify/pin/switch catalog, and allow invoke/lookup/cancel/readOutput.
     * `"reconcile"`: authenticate and fence epoch ONLY — never compare/pin/switch catalog, never create compute or a tool session;
     * returned handle carries the channel's current `catalogDigest` or `null`, allows lookup/cancel/readOutput, and rejects `invoke` with `INVALID_INPUT`.
     */
    intent?: ToolsSandboxAcquireIntent;
    signal: AbortSignal;
}

export interface ToolsSandboxManagedHandle {
    kind: "managed";
    sandbox: ToolsSandboxManaged;
    startId: string;
    workspaceRevision: string | null;
    catalogDigest: string | null;
}

export type ToolsSandboxAcquired =
    | { kind: "direct"; sandbox: ToolsSandbox }
    | ToolsSandboxManagedHandle;

export const TOOLS_SANDBOX_SESSION_OVER_MESSAGE = "The session is over, so its sandbox does not start again. Its files are still in the Workspace pane.";

export interface ToolsSandboxReleaseSessionRequest {
    binding: ToolsSandboxBinding | null;
    member: ToolsSandboxMemberIdentity;
}

export interface ToolsSandboxStopRequest {
    binding: ToolsSandboxBinding;
}

/** A sandbox without its compute. `sandboxId` is the same for all its starts, and `profileRevision` is that of the last one. */
export type ToolsSandboxIdentity = Omit<ToolsSandboxBinding, "allocationId">;

export interface ToolsSandboxReleaseRequest {
    sandbox: ToolsSandboxIdentity;
}

export interface ToolsSandboxProviderContext {
    readonly storage: ExtensionStorage;
    /** Ends this attempt after 30 seconds. A later one can come while this one still works, so stop here and keep nothing of it. */
    readonly signal: AbortSignal;
}

export interface ToolsSandboxSweepRequest {
    readonly signal: AbortSignal;
}

/**
 * Host-supplied managed sandbox provider contract.
 *
 * Provider-facing note: each provider declares the built-in tools its executor
 * supports; a managed AKS session has no `web_fetch` because the AKS provider
 * does not declare it. Runtime `getCurrentMetadata()` verification covers the
 * main session (names and canonical schemas); sub-agent tool isolation
 * (`swarm-task` and `swarm-explore`) is verified by the CI real-CLI test matrix
 * across all model families and enforced at invocation time by the managed
 * preToolUse hook.
 */
export interface ToolsSandboxProvider {
    readonly id: string;
    /**
     * Optional. PilotSwarm calls it when a Worker, a portal or a client starts, and waits for it before each other call.
     * `storage` is private to this provider and the same in all processes of the deployment. If it fails, the call that needs
     * the provider fails with `PROVIDER_UNAVAILABLE`, and a later call tries it again. So it can come more than once in one
     * process, also beside an earlier one that hangs. Each `storage` that you got stays good.
     */
    init?(context: ToolsSandboxProviderContext): Promise<void>;
    /**
     * Optional declaration that `ALLOCATION_LOST` returned by this provider is
     * authoritative from any worker (for example, backed by shared remote
     * state rather than a single worker's local process table). Defaults to
     * `false` when omitted. Only when `true` may the background job-exit
     * observer report an `ALLOCATION_LOST` answer on a call's own allocation
     * through the standard allocation-loss path (fenced on that allocation id).
     */
    readonly allocationLossVisibleFromAnyWorker?: boolean;
    listProfiles(): Promise<readonly ToolsSandboxProfile[]>;
    /**
     * Optional capability discovery hook returning executor-owned built-in tool
     * declarations (for a requested `toolFamily` at session open) and the
     * profile-wide effective-family digest (`builtInToolsDigest`). Must read
     * stored metadata only and never start compute. Omitting this method or
     * returning `builtInTools: undefined` admits zero native built-in tools.
     */
    getExecutorCapabilities?(request: ToolsSandboxCapabilitiesRequest): Promise<ToolsSandboxExecutorCapabilities>;
    acquire(request: ToolsSandboxAcquireRequest): Promise<ToolsSandboxAcquired>;
    sessionDehydrated?(binding: ToolsSandboxBinding, member: ToolsSandboxMember): Promise<void>;
    sessionRehydrated?(binding: ToolsSandboxBinding, member: ToolsSandboxMember): Promise<void>;
    // PilotSwarm repeats each of the next three until it works. It can call one again while an earlier call is still in flight.
    /** One session leaves a Shared sandbox: end what runs for it. The compute and the other sessions go on. */
    releaseSession(request: ToolsSandboxReleaseSessionRequest): Promise<void>;
    /** The compute ends, and the sandbox stays: it can start again, with a new `allocationId`. Keep what belongs to it. */
    stop(request: ToolsSandboxStopRequest): Promise<void>;
    /** The sandbox is released, and its compute is gone. Delete what you keep for it between its starts, for example a disk. */
    release(request: ToolsSandboxReleaseRequest): Promise<void>;
    /**
     * Look for compute that you lost, or that nobody owns any more. The Cleanup run calls it about once a minute, on one
     * Worker for the whole deployment. Two calls can overlap.
     */
    sweep?(request: ToolsSandboxSweepRequest): Promise<void>;
    /** Optional. Without it, the Workspace tab does not show the `ownFolders` of a profile. */
    readonly files?: ToolsSandboxFiles;
}

// ─── Typed Errors ────────────────────────────────────────────────────────────

const TOOLS_SANDBOX_PROVIDER_ERROR_BRAND = Symbol.for("pilotswarm.toolsSandbox.providerError");
const TOOLS_SANDBOX_SERVICE_ERROR_BRAND = Symbol.for("pilotswarm.toolsSandbox.serviceError");

export const TOOLS_SANDBOX_PROVIDER_ERROR_CODES = Object.freeze([
    "PROFILE_UNAVAILABLE",
    "PROVIDER_UNAVAILABLE",
    "ALLOCATION_LOST",
    "START_CHANGED",
    "STALE_EPOCH",
    "CATALOG_MISMATCH",
    "WORKSPACE_UNAVAILABLE",
    "SANDBOX_BUSY",
    "CALL_CONFLICT",
    "OUTPUT_EXPIRED",
    "RELEASE_UNCONFIRMED",
] as const);

export type ToolsSandboxErrorCode = (typeof TOOLS_SANDBOX_PROVIDER_ERROR_CODES)[number];

export const TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE: Readonly<Record<ToolsSandboxErrorCode, boolean>> = Object.freeze({
    PROFILE_UNAVAILABLE: false,
    PROVIDER_UNAVAILABLE: true,
    ALLOCATION_LOST: false,
    START_CHANGED: false,
    STALE_EPOCH: false,
    CATALOG_MISMATCH: false,
    WORKSPACE_UNAVAILABLE: true,
    SANDBOX_BUSY: true,
    CALL_CONFLICT: false,
    OUTPUT_EXPIRED: false,
    RELEASE_UNCONFIRMED: true,
});

export interface ToolsSandboxErrorInfo {
    code: ToolsSandboxErrorCode;
    message: string;
    retryable: boolean;
    retryAfterMs?: number;
}

export const TOOLS_SANDBOX_SERVICE_ERROR_CODES = Object.freeze([
    ...TOOLS_SANDBOX_PROVIDER_ERROR_CODES,
    "INVALID_INPUT",
    "FORBIDDEN",
    "FEATURE_DISABLED",
    "WORKSPACE_BUSY",
    "WORKSPACE_MISMATCH",
    "WORKSPACE_UNSUPPORTED",
    "WORKSPACE_NOT_FOUND",
    "WORKSPACE_FORBIDDEN",
    "CALL_OUTCOME_UNKNOWN",
    "SANDBOX_BINDING_MISSING",
    "SANDBOX_DELETED",
    "SANDBOX_DETACHED",
    "SANDBOX_NO_MEMBER",
    "SANDBOX_IN_USE",
    "IDEMPOTENCY_CONFLICT",
    "VERSION_CONFLICT",
    "NAME_IN_USE",
] as const);

export type ToolsSandboxServiceErrorCode = (typeof TOOLS_SANDBOX_SERVICE_ERROR_CODES)[number];

const SERVICE_ERROR_CODE_SET = new Set<string>(TOOLS_SANDBOX_SERVICE_ERROR_CODES);

export interface ToolsSandboxServiceErrorInfo {
    code: ToolsSandboxServiceErrorCode;
    message: string;
    retryable: boolean;
    retryAfterMs?: number;
    details?: Readonly<Record<string, unknown>>;
}

function deepFreezeJson<T>(value: T): T {
    if (value !== null && typeof value === "object") {
        Object.freeze(value);
        for (const key of Object.keys(value as Record<string, unknown>)) {
            deepFreezeJson((value as Record<string, unknown>)[key]);
        }
    }
    return value;
}

export class ToolsSandboxError extends Error {
    readonly code: ToolsSandboxServiceErrorCode;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
    readonly details?: Readonly<Record<string, unknown>>;

    constructor(info: ToolsSandboxServiceErrorInfo) {
        if (!info || typeof info !== "object" || typeof info.message !== "string") {
            throw invalidInput("ToolsSandboxError requires an info object with a string message.");
        }
        if (typeof info.code !== "string" || !SERVICE_ERROR_CODE_SET.has(info.code)) {
            throw invalidInput(`Unsupported ToolsSandboxError code: ${String((info as any).code)}.`);
        }
        if (typeof info.retryable !== "boolean") {
            throw invalidInput("ToolsSandboxError.retryable must be a boolean.");
        }
        if (info.retryAfterMs !== undefined
            && (typeof info.retryAfterMs !== "number" || !Number.isFinite(info.retryAfterMs) || info.retryAfterMs < 0)) {
            throw invalidInput("ToolsSandboxError.retryAfterMs must be a finite non-negative number.");
        }
        let frozenDetails: Readonly<Record<string, unknown>> | undefined;
        if (info.details !== undefined) {
            if (!isPlainObject(info.details)) {
                throw invalidInput("ToolsSandboxError.details must be a plain JSON-serializable object.");
            }
            const canonical = canonicalizeJsonRfc8785(info.details);
            frozenDetails = deepFreezeJson(JSON.parse(canonical) as Record<string, unknown>);
        }
        super(info.message);
        this.name = "ToolsSandboxError";
        this.code = info.code;
        this.retryable = info.retryable;
        if (info.retryAfterMs !== undefined) {
            this.retryAfterMs = info.retryAfterMs;
        }
        if (frozenDetails !== undefined) {
            this.details = frozenDetails;
        }
        Object.defineProperty(this, TOOLS_SANDBOX_SERVICE_ERROR_BRAND, {
            value: true,
            enumerable: false,
            configurable: false,
            writable: false,
        });
    }
}

export function isToolsSandboxError(error: unknown): error is ToolsSandboxError {
    if (error instanceof ToolsSandboxError) return true;
    if (!error || typeof error !== "object") return false;
    const candidate = error as Record<PropertyKey, unknown>;
    return candidate[TOOLS_SANDBOX_SERVICE_ERROR_BRAND] === true
        && typeof candidate.code === "string"
        && SERVICE_ERROR_CODE_SET.has(candidate.code)
        && typeof candidate.retryable === "boolean";
}

export class ToolsSandboxProviderError extends Error {
    readonly code: ToolsSandboxErrorCode;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;

    constructor(info: ToolsSandboxErrorInfo) {
        if (!info || typeof info !== "object" || typeof info.message !== "string") {
            throw invalidInput("ToolsSandboxProviderError requires an info object with a string message.");
        }
        const code = info.code;
        if (typeof code !== "string" || !Object.hasOwn(TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE, code)) {
            throw invalidInput(`Non-portable ToolsSandboxProviderError code: ${String(code)}.`);
        }
        const expectedRetryable = TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE[code as ToolsSandboxErrorCode];
        if (typeof info.retryable !== "boolean" || info.retryable !== expectedRetryable) {
            throw invalidInput(
                `ToolsSandboxProviderError "${code}" requires retryable=${String(expectedRetryable)}, got ${String(info.retryable)}.`,
            );
        }
        if (info.retryAfterMs !== undefined
            && (typeof info.retryAfterMs !== "number" || !Number.isFinite(info.retryAfterMs) || info.retryAfterMs < 0)) {
            throw invalidInput("ToolsSandboxProviderError.retryAfterMs must be a finite non-negative number.");
        }
        super(info.message);
        this.name = "ToolsSandboxProviderError";
        this.code = code as ToolsSandboxErrorCode;
        this.retryable = expectedRetryable;
        if (info.retryAfterMs !== undefined) {
            this.retryAfterMs = info.retryAfterMs;
        }
        Object.defineProperty(this, TOOLS_SANDBOX_PROVIDER_ERROR_BRAND, {
            value: true,
            enumerable: false,
            configurable: false,
            writable: false,
        });
    }
}

export function isToolsSandboxProviderError(error: unknown): error is ToolsSandboxProviderError {
    if (error instanceof ToolsSandboxProviderError) return true;
    if (!error || typeof error !== "object") return false;
    const candidate = error as Record<PropertyKey, unknown>;
    if (candidate[TOOLS_SANDBOX_PROVIDER_ERROR_BRAND] !== true) return false;
    const code = candidate.code;
    if (typeof code !== "string" || !Object.hasOwn(TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE, code)) return false;
    return candidate.retryable === TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE[code as ToolsSandboxErrorCode];
}

// ─── Tool Invocation & Recovery Types ────────────────────────────────────────

export type ToolsSandboxExecutionClass = "read" | "write";
export type ToolsSandboxJobTreeState = "exited" | "running";

export interface ToolsSandboxCallRef {
    callId: string;
    turnId: string | null;
    sourceCallId: string;
    inputHash: string;
    member: ToolsSandboxMember;
    allocationId: string;
    startId: string;
}

export interface ToolsSandboxCall {
    callId: string;
    name: string;
    arguments: unknown;
}

export interface ToolsSandboxManagedCall extends ToolsSandboxCall {
    ref: ToolsSandboxCallRef;
    executionClass: ToolsSandboxExecutionClass;
    /** A Workflow script makes this call: give the complete result, with its parts and `structuredContent`. */
    resultForm?: "script";
}

export interface ToolsSandboxResult {
    callId: string;
    result: unknown;
    exitCode?: number;
    outputHandle?: string;
}

export interface ToolsSandboxManagedResult extends ToolsSandboxResult {
    ref: ToolsSandboxCallRef;
    jobTreeState: ToolsSandboxJobTreeState;
    /** Optional one-line sandbox lifecycle notice (e.g. compute restarted after stop). */
    sandboxNote?: string;
}

export type ToolsSandboxLookup =
    | { status: "completed"; outcome: ToolsSandboxManagedResult }
    | { status: "running" }
    | { status: "notStarted" }
    | { status: "unknown"; jobTreeState: "exited" | "running" | "unknown" };

// Function-property syntax preserves strictFunctionTypes contravariance so a
// ToolsSandboxManaged handle cannot silently widen to direct ToolsSandbox.
export interface ToolsSandbox<
    Call extends ToolsSandboxCall = ToolsSandboxCall,
    Result extends ToolsSandboxResult = ToolsSandboxResult,
> {
    readonly invoke: (call: Call, signal: AbortSignal) => Promise<Result>;
}

export interface ToolsSandboxManaged
    extends ToolsSandbox<ToolsSandboxManagedCall, ToolsSandboxManagedResult> {
    /**
     * Look up a previously issued managed call ref.
     *
     * Provider contract invariant: `lookup` MUST NEVER return `{ status: "notStarted" }`
     * for a call that already completed while its background job tree may still live
     * (for the same startId); return `{ status: "completed", outcome }`
     * or `{ status: "unknown", jobTreeState }` instead.
     */
    lookup(ref: ToolsSandboxCallRef, signal: AbortSignal): Promise<ToolsSandboxLookup>;
    cancel(ref: ToolsSandboxCallRef, signal: AbortSignal): Promise<void>;
    readOutput(handle: string, offset: number, limit: number, signal: AbortSignal): Promise<Uint8Array>;
    /**
     * One message between a Workflow script in the sandbox and this worker (docs/sandboxes/provider-reference.md).
     * A provider that reports `supportsScripts` has it.
     */
    exchangeScript?(message: ToolsSandboxScriptMessage & { readonly ref: ToolsSandboxCallRef }, signal: AbortSignal): Promise<ToolsSandboxScriptReply>;
    /**
     * A person's message reached the running turn: each of these calls (`ref.callId`) whose command still waits answers now,
     * as after the end of `initial_wait`, and the command goes on in the background. No other call is touched.
     */
    moveToBackground?(callIds: readonly string[], signal: AbortSignal): Promise<void>;
}

/** To a script. The texts are base64. `start` is sent once, when the state is `reserved`. */
export interface ToolsSandboxScriptMessage {
    readonly start?: { readonly code: string; readonly stdin: string; readonly env: Readonly<Record<string, string>> };
    /** The answer to a request that the script made. */
    readonly answer?: { readonly id: number; readonly status: number; readonly body: string };
    /** How long the sandbox may wait for the next request of the script. */
    readonly waitMs?: number;
}

/**
 * `unknown`: the call that runs the script is not there. `reserved`: it has its place, and nothing runs. `running`: the
 * script runs or still has requests. `ended`: it ended, and all its requests were given out.
 */
export interface ToolsSandboxScriptReply {
    readonly state: "unknown" | "reserved" | "running" | "ended";
    readonly request?: { readonly id: number; readonly route: string; readonly body: string };
}

// ─── Workspace Provider Sandbox Extension Types ──────────────────────────────

export type WorkspaceSandboxOwner = SessionOwnerInfo;
type WorkspaceDefaultsRecord = NonNullable<ManagedSessionConfig["workspaceDefaults"]>;

export interface WorkspaceSandboxAttachRequest extends WorkspaceAttachRequest {
    workspaceRef?: string;
}

export interface WorkspaceSandboxDetachRequest extends WorkspaceReleaseRequest {
    workspaceRef?: string;
}

export type WorkspaceSandboxErrorCode =
    | "WORKSPACE_UNSUPPORTED"
    | "WORKSPACE_NOT_FOUND"
    | "WORKSPACE_FORBIDDEN"
    | "WORKSPACE_MISMATCH"
    | "WORKSPACE_BUSY"
    | "WORKSPACE_UNAVAILABLE";

export interface WorkspaceSandboxRefusal {
    ok: false;
    code: WorkspaceSandboxErrorCode;
    message: string;
    retryable: boolean;
    retryAfterMs?: number;
    /** The home sub-folder rule could not be checked: callers serve no folder (no cache, last-good or event path). */
    policyUnverified?: boolean;
}

/**
 * Provider-verified folder specification returned by `retainForSandbox` and
 * `describeForSandbox` for portal Workspace projection.
 *
 * Contract:
 * - Every `root` and `folder` in `folderSpecs` MUST be verified and authorized
 *   by the provider for this owner/sandbox — never unchecked caller request
 *   values passed through verbatim, and never internal provider dependency
 *   folders (such as `git-objects-*`).
 * - For a managed session, the portal Workspace pane opens folders before the
 *   first turn ONLY when the provider returns `folderSpecs`. If a provider
 *   omits `folderSpecs`, the pane answers unavailable until a worker reports
 *   opened folders in session events.
 */
export interface WorkspaceSandboxFolderSpec {
    name: string;
    root: string;
    folder?: string;
    required: boolean;
    isWorking: boolean;
    home?: boolean;
    /** The working folder of a Shared sandbox is an optional home: the sandbox runs without folders while it is away. */
    mayBeAway?: true;
}

export interface WorkspaceSandboxRetainRequest {
    sandboxId: string;
    owner: WorkspaceSandboxOwner;
    /** The sandbox provider. In a person's home, only `sandboxHomeFolder(providerId)` can be writable. */
    providerId: string;
    profileId: string;
    profileRevision: string;
    workspace: SessionWorkspace | null;
    defaults: WorkspaceDefaultsRecord | null;
    /** Optional composed folder specs persisted durably by retaining providers for multi-root combine. */
    folderSpecs?: readonly WorkspaceSandboxFolderSpec[];
    /**
     * Caller-minted random opaque reservation key generated BEFORE calling retainForSandbox.
     * The provider stores only its hash; a worker reconciling an interrupted `preparing`
     * reservation (whose workspaceRef was never returned) presents this same key.
     */
    reservationKey?: string;
    signal: AbortSignal;
}

export type WorkspaceSandboxRetainResult =
    | {
        ok: true; workspaceRef: string; workspace: ToolsSandboxWorkspace | null; folderSpecs?: readonly WorkspaceSandboxFolderSpec[];
        /** The root whose service keeps the folders. The release goes only to a Worker that has it, and names it again. */
        root?: string;
    }
    | WorkspaceSandboxRefusal;

export type WorkspaceSandboxTarget =
    | {
        lifetime: "dedicated";
        sandboxId: string;
        sessionId: string;
        rootSessionId: string;
        workspace: SessionWorkspace | null;
        defaults: WorkspaceDefaultsRecord | null;
    }
    | {
        lifetime: "shared";
        sandboxId: string;
        workspaceRef: string;
        sessionId?: string;
        workingDirectory?: ToolsSandboxDirectory | null;
    };

export interface WorkspaceSandboxDescribeRequest {
    owner: WorkspaceSandboxOwner;
    /** The sandbox provider. In a person's home, only `sandboxHomeFolder(providerId)` can be writable. */
    providerId: string;
    profileId: string;
    profileRevision: string;
    target: WorkspaceSandboxTarget;
    signal: AbortSignal;
    /** `release`: cleanup only (lease release); the home sub-folder rule is not applied. */
    purpose?: "release";
}

export type WorkspaceSandboxDescribeResult =
    | {
        ok: true;
        workspace: ToolsSandboxWorkspace | null;
        folderSpecs?: readonly WorkspaceSandboxFolderSpec[];
        /** Optional folders that were asked for and are away or refused now. The sandbox runs without them. */
        missing?: readonly WorkspaceSandboxFolderSpec[];
        /** The optional home is the only folder of the session, and it is away or refused now: the sandbox runs without folders. */
        missingHome?: { code: string; message: string };
    }
    | WorkspaceSandboxRefusal;

export type WorkspaceSandboxReleaseRequest =
    | {
        sandboxId: string;
        owner: WorkspaceSandboxOwner;
        workspaceRef: string;
        /** Target sandbox lifetime ("shared" default; "dedicated" releases a Dedicated checkout pin). */
        lifetime?: ToolsSandboxMode;
        reconcile?: false;
        /** What `retainForSandbox` said in `root`. A provider that cannot reach the service of this root refuses, and may be asked again. */
        root?: string;
        /** Optional reservation key if caller carries it. */
        reservationKey?: string;
        signal: AbortSignal;
    }
    | {
        sandboxId: string;
        owner: WorkspaceSandboxOwner;
        /** May be omitted or null ONLY when reconcile: true cleans up an interrupted reservation. */
        workspaceRef?: null;
        /** Target sandbox lifetime ("shared" default; "dedicated" releases a Dedicated checkout pin). */
        lifetime?: ToolsSandboxMode;
        reconcile: true;
        /** Not known: the reservation was interrupted before the answer of `retainForSandbox`. */
        root?: undefined;
        /**
         * Caller-minted reservation key originally sent on retainForSandbox; authorizes
         * worker-side reconcile release of an interrupted `preparing` reservation without a host token.
         */
        reservationKey?: string;
        signal: AbortSignal;
    };

export type WorkspaceSandboxReleaseResult =
    | { ok: true; preserved?: boolean; preservation?: Readonly<Record<string, unknown>> }
    | WorkspaceSandboxRefusal;

// ─── Validation, Default Resolution & RFC 8785 Hashing ───────────────────────

const TOOLS_SANDBOX_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
// Owner subjects are opaque strings from the sign-in system (Auth0 "auth0|...",
// Entra "_abc"/"-abc", email subjects "o'brien@contoso.com", Windows "DOMAIN\\alice", etc.).
// Refuse only empty, leading/trailing whitespace, >256 chars, or ASCII control characters;
// filesystem paths always encode through workspacePersonFolderName.
const TOOLS_SANDBOX_OWNER_SUBJECT_CONTROL_RE = /[\u0000-\u001F\u007F]/;
const TOOLS_SANDBOX_OWNER_SUBJECT_MAX_LENGTH = 256;
const MAX_CANONICAL_JSON_DEPTH = 128;
export const MAX_TOOLS_SANDBOX_AGENT_INSTRUCTIONS_LENGTH = 2000;
export const MAX_TOOLS_SANDBOX_WHEN_TO_CHOOSE_LENGTH = 300;
export const MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINES = 8;
export const MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINE_LENGTH = 200;
const LINE_BREAK_OR_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

const ALLOWED_PROFILE_KEYS = new Set<PropertyKey>([
    "profileId",
    "revision",
    "label",
    "accessSummary",
    "modes",
    "available",
    "programs",
    "supportsBackground",
    "idleTimeoutSeconds",
    "agentInstructions",
    "whenToChoose",
    "whatToExpect",
    "ownFolders",
]);

const ALLOWED_DIRECT_HANDLE_KEYS = new Set<PropertyKey>(["kind", "sandbox"]);
const ALLOWED_MANAGED_HANDLE_KEYS = new Set<PropertyKey>([
    "kind",
    "sandbox",
    "startId",
    "workspaceRevision",
    "catalogDigest",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function invalidInput(message: string): ToolsSandboxError {
    return new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message });
}

function assertExactOwnStringKeys(
    obj: Record<string, unknown>,
    allowed: ReadonlySet<PropertyKey>,
    label: string,
): string[] {
    const ownKeys = Reflect.ownKeys(obj);
    const stringKeys: string[] = [];
    for (const key of ownKeys) {
        if (typeof key !== "string") {
            throw invalidInput(`${label} must not contain symbol properties.`);
        }
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc?.enumerable) {
            throw invalidInput(`${label} must not contain non-enumerable property "${key}".`);
        }
        if (!allowed.has(key)) {
            throw invalidInput(`${label} contains unsupported field "${key}".`);
        }
        stringKeys.push(key);
    }
    return stringKeys;
}

const ALLOWED_CATALOG_KEYS = new Set<PropertyKey>(["ref", "digest", "tools"]);
const ALLOWED_CATALOG_TOOL_KEYS = new Set<PropertyKey>(["name", "inputSchema", "parameters", "description"]);

export function stripUndefinedSchemaFields(value: unknown): unknown {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
        return value.map((item) => (item === undefined ? null : stripUndefinedSchemaFields(item)));
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
        const prop = (value as Record<string, unknown>)[key];
        if (prop === undefined) continue;
        out[key] = stripUndefinedSchemaFields(prop);
    }
    return out;
}

/**
 * Compute the deterministic catalog digest matching the host executor contract:
 * SHA-256 lowercase hex of RFC 8785 canonical JSON over
 * `[{ name, schema: t.inputSchema ?? t.parameters ?? null }]`, filtered to
 * non-empty string names and sorted ascending by UTF-16 code units.
 * Strips own `undefined` schema properties before canonicalization so optional
 * TypeScript schema fields never break session open.
 */
export function computeToolsSandboxCatalogDigest(
    tools: readonly { readonly name: string; readonly inputSchema?: unknown; readonly parameters?: unknown }[],
): string {
    const projected = tools
        .filter((t) => typeof t?.name === "string" && t.name.length > 0)
        .map((t) => {
            const rawSchema = t.inputSchema !== undefined
                ? t.inputSchema
                : (t.parameters !== undefined ? t.parameters : null);
            return {
                name: t.name,
                schema: stripUndefinedSchemaFields(rawSchema),
            };
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const canonical = canonicalizeJsonRfc8785(projected);
    return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Validate a `ToolsSandboxCatalog` (`ref`, `digest`, and optional `tools`)
 * against the contract identifier rule (`TOOLS_SANDBOX_IDENTIFIER_RE`).
 * When `tools` is supplied, validates identifier names, rejects duplicates,
 * normalizes `parameters` -> `inputSchema` with RFC 8785 canonicalizability,
 * enforces `computeToolsSandboxCatalogDigest(tools) === digest`, and returns
 * a deeply frozen `ToolsSandboxCatalog`.
 */
export function validateToolsSandboxCatalog(catalog: unknown): ToolsSandboxCatalog {
    if (!isPlainObject(catalog)) {
        throw invalidInput("catalog.ref and catalog.digest must be valid identifiers.");
    }
    assertExactOwnStringKeys(catalog, ALLOWED_CATALOG_KEYS, "catalog");
    const rec = catalog as Record<string, unknown>;
    const ref = Object.hasOwn(rec, "ref") ? rec.ref : undefined;
    const digest = Object.hasOwn(rec, "digest") ? rec.digest : undefined;
    if (!isValidToolsSandboxIdentifier(ref) || !isValidToolsSandboxIdentifier(digest)) {
        throw invalidInput("catalog.ref and catalog.digest must be valid identifiers.");
    }
    const rawTools = Object.hasOwn(rec, "tools") ? rec.tools : undefined;
    if (rawTools === undefined) {
        return Object.freeze({ ref, digest });
    }
    if (!Array.isArray(rawTools)) {
        throw invalidInput("catalog.tools must be an array of { name, inputSchema } descriptors when provided.");
    }
    const seenNames = new Set<string>();
    const normalized: ToolsSandboxCatalogTool[] = [];
    for (let i = 0; i < rawTools.length; i += 1) {
        const rawTool = rawTools[i];
        if (!isPlainObject(rawTool)) {
            throw invalidInput(`catalog.tools[${i}] must be a plain object.`);
        }
        assertExactOwnStringKeys(rawTool, ALLOWED_CATALOG_TOOL_KEYS, `catalog.tools[${i}]`);
        const tRec = rawTool as Record<string, unknown>;
        const name = Object.hasOwn(tRec, "name") ? tRec.name : undefined;
        if (!isValidToolsSandboxIdentifier(name)) {
            throw invalidInput(`catalog.tools[${i}].name must be a valid ToolsSandbox identifier.`);
        }
        if (seenNames.has(name)) {
            throw invalidInput(`catalog.tools contains duplicate tool name "${name}".`);
        }
        seenNames.add(name);
        const hasInputSchema = Object.hasOwn(tRec, "inputSchema") && tRec.inputSchema !== undefined;
        const hasParameters = Object.hasOwn(tRec, "parameters") && tRec.parameters !== undefined;
        const rawSchema = hasInputSchema ? tRec.inputSchema : (hasParameters ? tRec.parameters : null);
        const cleanedSchema = stripUndefinedSchemaFields(rawSchema);
        const canonicalSchema = canonicalizeJsonRfc8785(cleanedSchema);
        const frozenSchema = deepFreezeJson(JSON.parse(canonicalSchema) as unknown);
        normalized.push(Object.freeze({ name, inputSchema: frozenSchema }));
    }
    normalized.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const computedDigest = computeToolsSandboxCatalogDigest(normalized);
    if (computedDigest !== digest) {
        throw invalidInput(
            `catalog.digest "${digest}" does not match computeToolsSandboxCatalogDigest(catalog.tools) "${computedDigest}".`,
        );
    }
    return Object.freeze({
        ref,
        digest,
        tools: Object.freeze(normalized),
    });
}

/**
 * Build an opaque `ToolsSandboxCatalog.ref` guaranteed to satisfy
 * `TOOLS_SANDBOX_IDENTIFIER_RE` (`[A-Za-z0-9][A-Za-z0-9._:-]{0,199}`, never `@`).
 */
export function buildToolsSandboxCatalogRef(
    profileId: string,
    profileRevision: string,
    suffix?: string,
): string {
    const parts = [profileId, profileRevision, ...(suffix ? [suffix] : [])]
        .map((p) => String(p ?? "").trim())
        .filter((p) => p.length > 0);
    const candidate = parts.join(":");
    if (isValidToolsSandboxIdentifier(candidate)) {
        return candidate;
    }
    const hash = crypto
        .createHash("sha256")
        .update(canonicalizeJsonRfc8785(parts), "utf8")
        .digest("hex")
        .slice(0, 40);
    return `cat:${hash}`;
}

export function isValidToolsSandboxIdentifier(value: unknown): value is string {
    return typeof value === "string" && TOOLS_SANDBOX_IDENTIFIER_RE.test(value);
}

/** The folder in a person's home that belongs to sandboxes. A session on the Worker follows no file below it. */
export const SANDBOX_HOME_FOLDER = ".sandbox";

/** Whether a real path is below such a folder. A disk can ignore case, so ".Sandbox" counts too. */
export function isBelowSandboxHomeFolder(realPath: string): boolean {
    return realPath.split(path.sep).some((part) => part.toLowerCase() === SANDBOX_HOME_FOLDER);
}

/** The one folder of a home that the sandboxes of this provider can write: ".sandbox/aks". A ":" in the name becomes "%3A". */
export function sandboxHomeFolder(providerId: string): string {
    if (!isValidToolsSandboxIdentifier(providerId)) {
        throw new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message: "A folder for a sandbox provider needs a valid provider ID." });
    }
    return `${SANDBOX_HOME_FOLDER}/${encodeURIComponent(providerId)}`;
}

/** Whether a path is the folder of some provider, exactly as `sandboxHomeFolder` writes it. */
export function isSandboxHomeFolder(value: unknown): value is string {
    if (typeof value !== "string" || !value.startsWith(`${SANDBOX_HOME_FOLDER}/`)) return false;
    try {
        const providerId = decodeURIComponent(value.slice(SANDBOX_HOME_FOLDER.length + 1));
        return isValidToolsSandboxIdentifier(providerId) && sandboxHomeFolder(providerId) === value;
    } catch {
        return false;
    }
}

/**
 * Validate an authenticated principal subject (supports IdP opaque IDs and proxy
 * email subjects such as "alice@dev.local" while rejecting whitespace, slashes,
 * control characters, and ".." traversal).
 */
export function isValidToolsSandboxOwnerSubject(value: unknown): value is string {
    return typeof value === "string"
        && value.length >= 1
        && value.length <= TOOLS_SANDBOX_OWNER_SUBJECT_MAX_LENGTH
        && value === value.trim()
        && !TOOLS_SANDBOX_OWNER_SUBJECT_CONTROL_RE.test(value);
}

/**
 * Validate a canonical stored ownerId ("<provider>:<subject>") without changing
 * the stored provider:subject format.
 */
export function isValidToolsSandboxOwnerId(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const sep = value.indexOf(":");
    if (sep <= 0 || sep === value.length - 1) return false;
    const provider = value.slice(0, sep);
    const subject = value.slice(sep + 1);
    return isValidToolsSandboxIdentifier(provider)
        && !provider.includes(":")
        && isValidToolsSandboxOwnerSubject(subject);
}

/**
 * Validate the exact ToolsSandboxSelection shape. Rejects unknown fields,
 * symbol/non-enumerable keys, prototype-inherited kind, host properties,
 * internal routing names ("system"), and unsafe identifiers with INVALID_INPUT.
 * Returns a frozen copy with only spec fields.
 */
export function validateToolsSandboxSelection(input: unknown): ToolsSandboxSelection {
    if (!isPlainObject(input)) {
        throw invalidInput("toolsSandbox selection must be a plain object.");
    }
    const ownKeys = Reflect.ownKeys(input);
    for (const key of ownKeys) {
        if (typeof key !== "string") {
            throw invalidInput("toolsSandbox selection must not contain symbol properties.");
        }
        const desc = Object.getOwnPropertyDescriptor(input, key);
        if (!desc?.enumerable) {
            throw invalidInput(`toolsSandbox selection must not contain non-enumerable property "${key}".`);
        }
    }
    if (!Object.hasOwn(input, "kind")) {
        throw invalidInput("toolsSandbox selection requires an own kind property.");
    }
    const kind = input.kind;

    if (kind === "null") {
        if (ownKeys.length !== 1) {
            throw invalidInput(
                `toolsSandbox selection of kind "null" does not accept extra fields: ${ownKeys.filter((k) => k !== "kind").map(String).join(", ")}.`,
            );
        }
        return Object.freeze({ kind: "null" });
    }

    if (kind === "dedicated") {
        if (ownKeys.length !== 2 || !Object.hasOwn(input, "profileId")) {
            throw invalidInput(`toolsSandbox selection of kind "dedicated" requires only { kind, profileId }.`);
        }
        const profileId = input.profileId;
        if (!isValidToolsSandboxIdentifier(profileId)) {
            throw invalidInput(`toolsSandbox selection "profileId" must match ${TOOLS_SANDBOX_IDENTIFIER_RE.source}.`);
        }
        return Object.freeze({ kind: "dedicated", profileId });
    }

    if (kind === "shared") {
        if (ownKeys.length !== 2 || !Object.hasOwn(input, "sandboxId")) {
            throw invalidInput(`toolsSandbox selection of kind "shared" requires only { kind, sandboxId }.`);
        }
        const sandboxId = input.sandboxId;
        if (!isValidToolsSandboxIdentifier(sandboxId)) {
            throw invalidInput(`toolsSandbox selection "sandboxId" must match ${TOOLS_SANDBOX_IDENTIFIER_RE.source}.`);
        }
        return Object.freeze({ kind: "shared", sandboxId });
    }

    throw invalidInput(`Unsupported toolsSandbox selection kind: ${String(kind)}.`);
}

export interface ResolveToolsSandboxSelectionInput {
    explicit?: unknown;
    userDefault?: unknown;
    deploymentDefault?: unknown;
}

/**
 * Resolve a new session's ToolsSandboxSelection once:
 * explicit > userDefault > deploymentDefault > { kind: "null" }.
 * Rejects invalid inputs without falling back, and refuses a deployment default
 * that targets a user's shared sandbox.
 */
export function resolveToolsSandboxSelection(
    input: ResolveToolsSandboxSelectionInput,
): ToolsSandboxSelection {
    let deployment: ToolsSandboxSelection | undefined;
    if (input.deploymentDefault !== undefined) {
        deployment = validateToolsSandboxSelection(input.deploymentDefault);
        if (deployment.kind === "shared") {
            throw invalidInput("Deployment default toolsSandbox cannot select a user's shared sandbox.");
        }
    }
    const user = input.userDefault !== undefined
        ? validateToolsSandboxSelection(input.userDefault)
        : undefined;
    const explicit = input.explicit !== undefined
        ? validateToolsSandboxSelection(input.explicit)
        : undefined;

    return explicit ?? user ?? deployment ?? DEFAULT_TOOLS_SANDBOX_SELECTION;
}

/** Shown with a profile list and in the refusal, while the person's "Tool sandboxes" flag is off. */
export const TOOLS_SANDBOX_OFF_NOTICE = 'Tool sandboxes are off for you. Turn on "Tool sandboxes" in Settings, Feature flags.';

/** The refusal of a sandbox when the person's "Tool sandboxes" flag is off (false) or could not be read (null). */
export function toolsSandboxFlagRefusal(enabled: false | null): ToolsSandboxError {
    return enabled === false
        ? new ToolsSandboxError({
            code: "FEATURE_DISABLED",
            retryable: false,
            message: TOOLS_SANDBOX_OFF_NOTICE,
        })
        : new ToolsSandboxError({
            code: "SANDBOX_BUSY",
            retryable: true,
            message: 'The setting "Tool sandboxes" could not be read. Try again.',
        });
}

/**
 * The owner's "Tool sandboxes" flag decides about the sandbox of a new session. Off: an explicit sandbox
 * is refused, and a default does not apply. Not readable (null): refused, never the Worker without a word.
 */
export function applyToolsSandboxFlag(
    selection: ToolsSandboxSelection,
    enabled: boolean | null,
    explicit: boolean,
): ToolsSandboxSelection {
    if (selection.kind === "null" || enabled === true) return selection;
    if (explicit || enabled === null) throw toolsSandboxFlagRefusal(enabled);
    return DEFAULT_TOOLS_SANDBOX_SELECTION;
}

/** A session was created without a choice, and its default sandbox is gone or not available: say so, and what to do. */
export function refuseGoneToolsSandboxDefault(error: any): never {
    const deleted = error?.code === "SANDBOX_DETACHED" || error?.details?.reason === "shared_sandbox_unavailable";
    if (!deleted && error?.code !== "PROFILE_UNAVAILABLE") throw error;
    throw new ToolsSandboxError({
        code: deleted ? "SANDBOX_DELETED" : "PROFILE_UNAVAILABLE",
        retryable: false,
        message: `${deleted ? "Your default sandbox no longer exists." : "The profile of your default sandbox is not available."} `
            + "Choose where this session runs, or set another default in Settings, Sandboxes.",
    });
}

/**
 * Guard for persisted post-migration session sandbox selections.
 * Missing or unreadable records fail closed with SANDBOX_BINDING_MISSING
 * and never fall back to Worker ({ kind: "null" }).
 */
export function requireStoredToolsSandboxSelection(stored: unknown): ToolsSandboxSelection {
    try {
        return validateToolsSandboxSelection(stored);
    } catch {
        throw new ToolsSandboxError({
            code: "SANDBOX_BINDING_MISSING",
            retryable: false,
            message: "Session sandbox selection is missing or unreadable.",
        });
    }
}

/**
 * Serialize a strict I-JSON value according to RFC 8785 (JCS).
 * Rejects non-JSON values (undefined, NaN, Infinity, bigint, symbol, function,
 * non-plain objects, circular references, lone UTF-16 surrogates, symbol or
 * non-enumerable keys, extra array properties, and excessive depth) with
 * INVALID_INPUT.
 */
function hasLoneSurrogate(str: string): boolean {
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            if (i + 1 >= str.length) return true;
            const next = str.charCodeAt(i + 1);
            if (next < 0xdc00 || next > 0xdfff) return true;
            i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
        }
    }
    return false;
}

export function canonicalizeJsonRfc8785(value: unknown): string {
    const seen = new Set<object>();

    const serialize = (node: unknown, depth: number): string => {
        if (depth > MAX_CANONICAL_JSON_DEPTH) {
            throw invalidInput(`Managed tool arguments exceed maximum nesting depth (${MAX_CANONICAL_JSON_DEPTH}).`);
        }
        if (node === null) return "null";
        const type = typeof node;
        if (type === "boolean") return node ? "true" : "false";
        if (type === "string") {
            if (hasLoneSurrogate(node as string)) {
                throw invalidInput("Managed tool arguments must not contain lone UTF-16 surrogates.");
            }
            return JSON.stringify(node);
        }
        if (type === "number") {
            if (!Number.isFinite(node as number)) {
                throw invalidInput("Managed tool arguments must be valid finite JSON numbers.");
            }
            return Object.is(node, -0) ? "0" : JSON.stringify(node);
        }
        if (type !== "object") {
            throw invalidInput(`Managed tool arguments contain non-JSON value of type ${type}.`);
        }
        const obj = node as object;
        if (seen.has(obj)) {
            throw invalidInput("Managed tool arguments contain a circular reference.");
        }
        seen.add(obj);
        try {
            if (Array.isArray(obj)) {
                const ownKeys = Reflect.ownKeys(obj);
                if (ownKeys.length !== obj.length + 1) {
                    throw invalidInput("Managed tool arguments arrays must not be sparse or carry extra properties.");
                }
                const items = new Array<string>(obj.length);
                for (let i = 0; i < obj.length; i += 1) {
                    if (!Object.hasOwn(obj, i)) {
                        throw invalidInput("Managed tool arguments cannot contain sparse arrays.");
                    }
                    items[i] = serialize(obj[i], depth + 1);
                }
                return `[${items.join(",")}]`;
            }
            if (!isPlainObject(obj)) {
                throw invalidInput("Managed tool arguments must consist solely of plain JSON values.");
            }
            const ownKeys = Reflect.ownKeys(obj);
            const stringKeys: string[] = [];
            for (const key of ownKeys) {
                if (typeof key !== "string") {
                    throw invalidInput("Managed tool arguments must not contain symbol keys.");
                }
                const desc = Object.getOwnPropertyDescriptor(obj, key);
                if (!desc?.enumerable) {
                    throw invalidInput(`Managed tool arguments must not contain non-enumerable key "${key}".`);
                }
                if (hasLoneSurrogate(key)) {
                    throw invalidInput("Managed tool arguments keys must not contain lone UTF-16 surrogates.");
                }
                stringKeys.push(key);
            }
            // RFC 8785 sorts object keys by UTF-16 code units.
            stringKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
            const pairs = new Array<string>(stringKeys.length);
            for (let i = 0; i < stringKeys.length; i += 1) {
                const k = stringKeys[i];
                const v = obj[k];
                pairs[i] = `${JSON.stringify(k)}:${serialize(v, depth + 1)}`;
            }
            return `{${pairs.join(",")}}`;
        } finally {
            seen.delete(obj);
        }
    };

    return serialize(value, 0);
}

/**
 * Compute the portable managed-call inputHash: lowercase SHA-256 hex digest of
 * the RFC 8785 canonical JSON serialization of `{ name, arguments }`.
 */
export function computeToolsSandboxInputHash(name: string, args: unknown): string {
    if (!isValidToolsSandboxIdentifier(name)) {
        throw invalidInput("Tool name must be a valid identifier.");
    }
    const canonical = canonicalizeJsonRfc8785({ name, arguments: args });
    return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function normalizeToolsSandboxAgentInstructions(raw: unknown): string | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw !== "string") {
        throw invalidInput("ToolsSandboxProfile.agentInstructions must be a string.");
    }
    if (raw.includes("\u0000")) {
        throw invalidInput("ToolsSandboxProfile.agentInstructions must not contain NUL characters.");
    }
    const trimmed = raw.trim();
    if (trimmed.length > MAX_TOOLS_SANDBOX_AGENT_INSTRUCTIONS_LENGTH) {
        throw invalidInput(
            `ToolsSandboxProfile.agentInstructions must be at most ${MAX_TOOLS_SANDBOX_AGENT_INSTRUCTIONS_LENGTH} characters.`,
        );
    }
    return trimmed.length === 0 ? undefined : trimmed;
}

/** One line of plain text for people, or undefined when there is nothing to read. */
function textForPeople(value: unknown, field: string, maxLength: number): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw invalidInput(`ToolsSandboxProfile.${field} must be a string.`);
    const text = value.trim();
    if (LINE_BREAK_OR_CONTROL_RE.test(text)) throw invalidInput(`ToolsSandboxProfile.${field} must not contain line breaks or control characters.`);
    if (text.length > maxLength) throw invalidInput(`ToolsSandboxProfile.${field} must be at most ${maxLength} characters.`);
    return text || undefined;
}

function linesForPeople(value: unknown, field: string): readonly string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw invalidInput(`ToolsSandboxProfile.${field} must be an array of strings.`);
    if (value.length > MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINES) {
        throw invalidInput(`ToolsSandboxProfile.${field} must have at most ${MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINES} lines.`);
    }
    const lines = Array.from(value, (line, index) => textForPeople(line ?? null, `${field}[${index}]`, MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINE_LENGTH))
        .filter((line) => line !== undefined);
    return lines.length > 0 ? Object.freeze(lines) : undefined;
}

function checkOwnFolders(value: unknown): readonly ToolsSandboxOwnFolder[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 4) throw invalidInput("ToolsSandboxProfile.ownFolders must be an array with at most 4 folders.");
    const names = new Set<string>();
    const folders = Array.from(value, (one) => {
        const isPath = typeof one?.path === "string" && one.path.length <= 1024 && /^(?:\/[^/\0]+)+$/.test(one.path) && !one.path.split("/").some((part: string) => part === "." || part === "..");
        if (!isPlainObject(one) || Object.keys(one).some((key) => key !== "name" && key !== "path")
            || typeof one.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(one.name) || names.has(one.name) || !isPath) {
            throw invalidInput("Each folder of ToolsSandboxProfile.ownFolders needs a name of its own and a full path.");
        }
        names.add(one.name);
        return Object.freeze({ name: one.name, path: one.path as string });
    });
    return folders.length > 0 ? Object.freeze(folders) : undefined;
}

/**
 * Validate a profile returned by a ToolsSandboxProvider, rejecting unknown or
 * host-specific fields. Returns a frozen copy containing only spec fields.
 */
export function validateToolsSandboxProfile(profile: unknown): ToolsSandboxProfile {
    if (!isPlainObject(profile)) {
        throw invalidInput("ToolsSandboxProfile must be a plain object.");
    }
    assertExactOwnStringKeys(profile, ALLOWED_PROFILE_KEYS, "ToolsSandboxProfile");

    const profileId = profile.profileId;
    const revision = profile.revision;
    const label = profile.label;
    const accessSummary = profile.accessSummary;
    const modes = profile.modes;
    const available = profile.available;
    const programs = profile.programs;
    const supportsBackground = profile.supportsBackground;
    const idleTimeoutSeconds = Object.hasOwn(profile, "idleTimeoutSeconds")
        ? profile.idleTimeoutSeconds
        : undefined;
    const rawAgentInstructions = Object.hasOwn(profile, "agentInstructions")
        ? profile.agentInstructions
        : undefined;

    if (!isValidToolsSandboxIdentifier(profileId)) {
        throw invalidInput("ToolsSandboxProfile.profileId must be a valid identifier.");
    }
    if (!isValidToolsSandboxIdentifier(revision)) {
        throw invalidInput("ToolsSandboxProfile.revision must be a valid identifier.");
    }
    if (typeof label !== "string" || label.trim().length === 0) {
        throw invalidInput("ToolsSandboxProfile.label must be a non-empty string.");
    }
    if (typeof accessSummary !== "string") {
        throw invalidInput("ToolsSandboxProfile.accessSummary must be a string.");
    }
    if (!Array.isArray(modes) || modes.length === 0
        || modes.some((m) => m !== "dedicated" && m !== "shared")) {
        throw invalidInput("ToolsSandboxProfile.modes must list dedicated and/or shared.");
    }
    if (typeof available !== "boolean") {
        throw invalidInput("ToolsSandboxProfile.available must be a boolean.");
    }
    if (!Array.isArray(programs) || programs.some((p) => typeof p !== "string")) {
        throw invalidInput("ToolsSandboxProfile.programs must be a string array.");
    }
    if (typeof supportsBackground !== "boolean") {
        throw invalidInput("ToolsSandboxProfile.supportsBackground must be a boolean.");
    }
    if (idleTimeoutSeconds !== undefined && idleTimeoutSeconds !== null) {
        if (typeof idleTimeoutSeconds !== "number"
            || !Number.isInteger(idleTimeoutSeconds)
            || idleTimeoutSeconds < 60) {
            throw invalidInput("ToolsSandboxProfile.idleTimeoutSeconds must be an integer >= 60 or null.");
        }
    }
    const agentInstructions = normalizeToolsSandboxAgentInstructions(rawAgentInstructions);
    const whenToChoose = textForPeople(profile.whenToChoose, "whenToChoose", MAX_TOOLS_SANDBOX_WHEN_TO_CHOOSE_LENGTH);
    const whatToExpect = linesForPeople(profile.whatToExpect, "whatToExpect");
    const ownFolders = checkOwnFolders(profile.ownFolders);

    return Object.freeze({
        profileId,
        revision,
        label,
        accessSummary,
        modes: Object.freeze([...modes] as ToolsSandboxMode[]),
        available,
        programs: Object.freeze([...programs]),
        supportsBackground,
        ...(idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds: idleTimeoutSeconds as number | null } : {}),
        ...(agentInstructions !== undefined ? { agentInstructions } : {}),
        ...(whenToChoose !== undefined ? { whenToChoose } : {}),
        ...(whatToExpect !== undefined ? { whatToExpect } : {}),
        ...(ownFolders !== undefined ? { ownFolders } : {}),
    });
}

function normalizeStringSet(values: readonly string[] | undefined, lowercase = false): string[] {
    if (!Array.isArray(values)) return [];
    return [...new Set(values.map((v) => {
        const trimmed = String(v).trim();
        return lowercase ? trimmed.toLowerCase() : trimmed;
    }).filter((v) => v.length > 0))]
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const LEGACY_WINDOWS_POWERSHELL_SUBSET_NAMES: ReadonlySet<string> = new Set([
    "powershell",
    "read_powershell",
    "stop_powershell",
    "list_powershell",
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function parseOptionalSha256Digest(
    raw: unknown,
    label: string,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly reason: string } {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    if (typeof raw !== "string") {
        return { ok: false, reason: `${label} must be a 64-character lowercase SHA-256 hex digest` };
    }
    const trimmed = raw.trim();
    if (!SHA256_HEX_RE.test(trimmed)) {
        return { ok: false, reason: `${label} must be a 64-character lowercase SHA-256 hex digest` };
    }
    return { ok: true, value: trimmed };
}

/**
 * Compute a deterministic SHA-256 hex digest covering `{ name, description, inputSchema }`
 * of a supplied descriptor array. Retained for verifying legacy Windows PowerShell-only
 * `profileSnapshot.builtInToolsDigest` pins against the matching PowerShell subset;
 * never used to synthesize a provider-wide `builtInFamiliesDigest`.
 */
export function computeToolsSandboxBuiltInToolsDigest(
    builtInTools?: readonly { readonly name: string; readonly description?: string; readonly inputSchema?: unknown; readonly parameters?: unknown }[] | null,
): string | null {
    if (!Array.isArray(builtInTools) || builtInTools.length === 0) return null;
    const normalized = builtInTools
        .filter((d) => d && typeof d.name === "string" && d.name.length > 0)
        .map((d) => {
            const rawSchema = d.inputSchema !== undefined && d.inputSchema !== null
                ? d.inputSchema
                : (d.parameters !== undefined && d.parameters !== null ? d.parameters : { type: "object", properties: {} });
            return {
                name: d.name,
                description: typeof d.description === "string" ? d.description : null,
                inputSchema: stripUndefinedSchemaFields(rawSchema),
            };
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (normalized.length === 0) return null;
    return crypto.createHash("sha256").update(canonicalizeJsonRfc8785(normalized), "utf8").digest("hex");
}

/**
 * Capture the profile-derived routing, mode, and isolation inputs for compatibility
 * checks on repin. Stores provider-wide `caps.builtInToolsDigest` in
 * `builtInFamiliesDigest` (never derived from per-family `caps.builtInTools`),
 * preserves optional provider-supplied `caps.legacyBuiltInToolsDigest` in legacy
 * `builtInToolsDigest` for rollback dual-read compatibility (never derived from
 * the full family catalog), keeps exact-case tool names, and never synthesizes
 * tools from `profile.programs`.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla VerifyPinnedSnapshotCompatibility, VerifyStoppedMintCandidate
export function buildToolsSandboxProfileSnapshot(
    profile: ToolsSandboxProfile,
    caps?: {
        readonly tools?: readonly string[];
        readonly supportsScripts?: boolean;
        readonly sandboxOs?: ToolsSandboxOs;
        readonly builtInToolsVersion?: string | null;
        readonly builtInTools?: readonly { readonly name: string; readonly description?: string; readonly inputSchema?: unknown; readonly parameters?: unknown }[] | null;
        readonly builtInToolsDigest?: string | null;
        readonly legacyBuiltInToolsDigest?: string | null;
    } | null,
): ToolsSandboxProfileSnapshot {
    const programs = normalizeStringSet(profile.programs, true);
    const modes = ([...new Set(profile.modes)].sort() as ToolsSandboxMode[]);
    const sandboxOs = caps?.sandboxOs === "windows" ? "windows" : undefined;
    const tools = caps?.tools ? normalizeStringSet(caps.tools) : [];
    const builtInToolsVersion = typeof caps?.builtInToolsVersion === "string" && caps.builtInToolsVersion.trim().length > 0
        ? caps.builtInToolsVersion.trim()
        : undefined;
    const familiesDigestParsed = parseOptionalSha256Digest(caps?.builtInToolsDigest, "caps.builtInToolsDigest");
    if (!familiesDigestParsed.ok) {
        throw invalidInput(familiesDigestParsed.reason);
    }
    const legacyDigestParsed = parseOptionalSha256Digest(caps?.legacyBuiltInToolsDigest, "caps.legacyBuiltInToolsDigest");
    if (!legacyDigestParsed.ok) {
        throw invalidInput(legacyDigestParsed.reason);
    }
    const builtInFamiliesDigest = familiesDigestParsed.value ?? undefined;
    const builtInToolsDigest = legacyDigestParsed.value ?? undefined;
    const agentInstructions = normalizeToolsSandboxAgentInstructions(profile.agentInstructions);
    return Object.freeze({
        revision: profile.revision,
        accessSummary: String(profile.accessSummary ?? "").trim(),
        modes,
        programs,
        supportsBackground: Boolean(profile.supportsBackground),
        tools,
        supportsScripts: Boolean(caps?.supportsScripts),
        ...(sandboxOs ? { sandboxOs } : {}),
        ...(builtInToolsVersion ? { builtInToolsVersion } : {}),
        ...(builtInToolsDigest ? { builtInToolsDigest } : {}),
        ...(builtInFamiliesDigest ? { builtInFamiliesDigest } : {}),
        ...(agentInstructions !== undefined ? { agentInstructions } : {}),
    });
}

/**
 * `needsNewRevision`: the definitions of a revision changed under it. That is the operator's mistake, and a new revision
 * repairs it.
 */
export type ToolsSandboxProfileCompatibility =
    | { readonly compatible: true }
    | { readonly compatible: false; readonly reason: string; readonly needsNewRevision?: true };

/** An operating system is part of the walls of a sandbox: it never changes for an existing one. */
function checkToolsSandboxOs(
    pinned: ToolsSandboxProfileSnapshot,
    candidateCaps: { readonly sandboxOs?: ToolsSandboxOs } | null | undefined,
): ToolsSandboxProfileCompatibility {
    const pinnedOs: ToolsSandboxOs = pinned.sandboxOs === "windows" ? "windows" : "linux";
    const candidateOs: ToolsSandboxOs = candidateCaps?.sandboxOs === "windows" ? "windows" : "linux";
    return pinnedOs === candidateOs ? { compatible: true }
        : { compatible: false, reason: `sandbox OS changed from "${pinnedOs}" to "${candidateOs}"` };
}

/** One revision always has the same tool definitions. */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla VerifyPinnedSnapshotCompatibility, VerifyStoppedMintCandidate
export function checkToolsSandboxSameRevisionCompatibility(input: {
    readonly pinned: ToolsSandboxProfileSnapshot;
    readonly candidateCaps?: {
        readonly sandboxOs?: ToolsSandboxOs;
        readonly builtInTools?: readonly { readonly name: string; readonly description?: string; readonly inputSchema?: unknown; readonly parameters?: unknown }[] | null;
        readonly builtInToolsDigest?: string | null;
        readonly legacyBuiltInToolsDigest?: string | null;
    } | null;
}): ToolsSandboxProfileCompatibility {
    const { pinned, candidateCaps } = input;
    const os = checkToolsSandboxOs(pinned, candidateCaps);
    if (!os.compatible) return os;

    const candFamilies = parseOptionalSha256Digest(candidateCaps?.builtInToolsDigest, "candidate builtInToolsDigest");
    if (!candFamilies.ok) return { compatible: false, reason: candFamilies.reason };
    const candLegacy = parseOptionalSha256Digest(candidateCaps?.legacyBuiltInToolsDigest, "candidate legacyBuiltInToolsDigest");
    if (!candLegacy.ok) return { compatible: false, reason: candLegacy.reason };
    const changed = (reason: string): ToolsSandboxProfileCompatibility => ({ compatible: false, reason, needsNewRevision: true });
    const pinnedFamilies = parseOptionalSha256Digest(pinned.builtInFamiliesDigest, "pinned builtInFamiliesDigest");
    if (!pinnedFamilies.ok) return changed(pinnedFamilies.reason);
    const pinnedLegacy = parseOptionalSha256Digest(pinned.builtInToolsDigest, "pinned legacy builtInToolsDigest");
    if (!pinnedLegacy.ok) return changed(pinnedLegacy.reason);

    if (pinnedFamilies.value !== null) {
        return pinnedFamilies.value === candFamilies.value ? { compatible: true }
            : changed("built-in tool definitions changed (profile digest differs)");
    }

    if (pinnedLegacy.value !== null) {
        let candidateLegacyPsDigest: string | null = candLegacy.value;
        if (candidateLegacyPsDigest === null && Array.isArray(candidateCaps?.builtInTools)) {
            const psSubset = candidateCaps.builtInTools.filter(
                (d) => d && typeof d.name === "string" && LEGACY_WINDOWS_POWERSHELL_SUBSET_NAMES.has(d.name),
            );
            candidateLegacyPsDigest = computeToolsSandboxBuiltInToolsDigest(psSubset);
        }
        if (candidateLegacyPsDigest === null) {
            return changed("cannot verify legacy PowerShell tool definitions against pinned digest");
        }
        if (candidateLegacyPsDigest !== pinnedLegacy.value) {
            return changed("PowerShell tool definitions changed (schema or description differs)");
        }
    }

    return { compatible: true };
}

/** The walls of a sandbox: the mode, the operating system and the declared isolation. They stay the same at each start. */
function checkToolsSandboxWalls(input: {
    readonly pinned: ToolsSandboxProfileSnapshot;
    readonly candidate: ToolsSandboxProfile;
    readonly lifetime: ToolsSandboxMode;
    readonly candidateCaps?: { readonly sandboxOs?: ToolsSandboxOs } | null;
}): ToolsSandboxProfileCompatibility {
    const { pinned, candidate, lifetime, candidateCaps } = input;
    if (!Array.isArray(candidate.modes) || !candidate.modes.includes(lifetime)) {
        return { compatible: false, reason: `mode "${lifetime}" is no longer supported` };
    }
    const os = checkToolsSandboxOs(pinned, candidateCaps);
    if (!os.compatible) return os;
    if (typeof pinned.accessSummary !== "string") {
        return { compatible: false, reason: "cannot verify declared isolation without pinned accessSummary" };
    }
    const pinnedIso = pinned.accessSummary.trim();
    const candidateIso = String(candidate.accessSummary ?? "").trim();
    if (pinnedIso !== candidateIso) {
        return { compatible: false, reason: `declared isolation changed from "${pinnedIso}" to "${candidateIso}"` };
    }
    return { compatible: true };
}

/**
 * A stopped sandbox takes another revision of its profile if the walls stay the same. Tools and their definitions, programs,
 * background commands and scripts can change in both directions, because the session opens with the definitions of the
 * revision that starts. A revision that offers tools must have a digest of them: without it, a later change cannot be seen.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla VerifyStoppedMintCandidate
export function checkToolsSandboxProfileRepinCompatibility(input: {
    readonly pinned: ToolsSandboxProfileSnapshot;
    readonly candidate: ToolsSandboxProfile;
    readonly lifetime: ToolsSandboxMode;
    readonly candidateCaps?: {
        readonly tools?: readonly string[];
        readonly sandboxOs?: ToolsSandboxOs;
        readonly builtInTools?: readonly unknown[] | null;
        readonly builtInToolsDigest?: string | null;
    } | null;
}): ToolsSandboxProfileCompatibility {
    const walls = checkToolsSandboxWalls(input);
    if (!walls.compatible) return walls;
    const { candidateCaps } = input;
    const digest = parseOptionalSha256Digest(candidateCaps?.builtInToolsDigest, "candidate builtInToolsDigest");
    if (!digest.ok) return { compatible: false, reason: digest.reason };
    if (digest.value === null && (candidateCaps?.tools?.length || candidateCaps?.builtInTools?.length)) {
        return { compatible: false, reason: "candidate is missing a valid builtInToolsDigest for offered tools" };
    }
    return { compatible: true };
}

/** The refusal of a profile that this sandbox cannot use, with what a person can do about it. */
export function toolsSandboxProfileRefusal(
    profileId: string,
    revision: string | null | undefined,
    refused: { readonly reason: string; readonly needsNewRevision?: true },
): ToolsSandboxProviderError {
    return new ToolsSandboxProviderError({
        code: "PROFILE_UNAVAILABLE",
        retryable: false,
        message: refused.needsNewRevision
            ? `Profile "${profileId}" changed, but its revision "${revision}" stayed the same (${refused.reason}). `
                + "Ask the operator to give the profile a new revision: this sandbox then takes it at its next start. "
                + "Or start a new session (Dedicated) or create a new named sandbox (Shared)."
            : `Profile "${profileId}" changed in a way that this sandbox cannot take over (${refused.reason}); start a new session (Dedicated) or create a new named sandbox (Shared).`,
    });
}

/**
 * Shared profile-repin verifier used by both session open (`worker.ts`) and
 * allocation minting (`tools-sandbox-journal.ts`). Each start needs the same walls.
 * The same revision also needs the same definitions, and its tools never widen.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla VerifyPinnedSnapshotCompatibility, VerifyStoppedMintCandidate
export async function verifyToolsSandboxProfileRepin(input: {
    readonly profileId: string;
    readonly currentRevision: string | null | undefined;
    readonly lifetime: ToolsSandboxMode;
    readonly pinnedSnapshot: ToolsSandboxProfileSnapshot | null | undefined;
    readonly candidate: ToolsSandboxProfile;
    readonly allProfiles: readonly ToolsSandboxProfile[];
    readonly candidateCaps: ToolsSandboxExecutorCapabilities | null;
    readonly fetchCaps: (profileRevision: string) => Promise<ToolsSandboxExecutorCapabilities | null>;
}): Promise<{ readonly snapshot: ToolsSandboxProfileSnapshot }> {
    const {
        profileId,
        currentRevision,
        lifetime,
        pinnedSnapshot,
        candidate,
        allProfiles,
        candidateCaps,
        fetchCaps,
    } = input;

    const revisionChanged = Boolean(currentRevision && candidate.revision !== currentRevision);
    if (revisionChanged) {
        let effectivePinned: ToolsSandboxProfileSnapshot | null = pinnedSnapshot ?? null;
        if (!effectivePinned) {
            const oldProfile = allProfiles.find(
                (p) => p.profileId === profileId && p.revision === currentRevision,
            );
            if (oldProfile) {
                const oldCaps = await fetchCaps(oldProfile.revision);
                effectivePinned = buildToolsSandboxProfileSnapshot(oldProfile, oldCaps);
            }
        }
        if (!effectivePinned) {
            throw new ToolsSandboxProviderError({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: `Cannot verify that profile "${profileId}" revision "${candidate.revision}" has the same isolation as "${currentRevision}"; start a new session (Dedicated) or create a new named sandbox (Shared).`,
            });
        }
        const compat = checkToolsSandboxProfileRepinCompatibility({
            pinned: effectivePinned,
            candidate,
            lifetime,
            candidateCaps,
        });
        if (!compat.compatible) throw toolsSandboxProfileRefusal(profileId, candidate.revision, compat);
    } else if (pinnedSnapshot) {
        const walls = checkToolsSandboxWalls({ pinned: pinnedSnapshot, candidate, lifetime, candidateCaps });
        const compat = walls.compatible ? checkToolsSandboxSameRevisionCompatibility({ pinned: pinnedSnapshot, candidateCaps }) : walls;
        if (!compat.compatible) throw toolsSandboxProfileRefusal(profileId, candidate.revision, compat);
    }

    const baseSnapshot = buildToolsSandboxProfileSnapshot(candidate, candidateCaps);
    // Monotone non-widening same-revision invariant: whenever `pinnedSnapshot.tools`
    // is recorded, clamp `tools` to the exact-case intersection `pinned.tools ∩ candidate.tools`
    // on EVERY same-revision repin (including after a legacy snapshot already adopted
    // `builtInFamiliesDigest`) so clamped tool ceilings can never grow back.
    if (
        !revisionChanged
        && pinnedSnapshot
        && Array.isArray(pinnedSnapshot.tools)
    ) {
        const pinnedSet = new Set(normalizeStringSet(pinnedSnapshot.tools));
        const narrowedTools = (baseSnapshot.tools ?? []).filter((t) => pinnedSet.has(t));
        return {
            snapshot: Object.freeze({
                ...baseSnapshot,
                tools: narrowedTools,
            }),
        };
    }

    return { snapshot: baseSnapshot };
}

/**
 * Validate the handle returned by provider.acquire(request) before any tool
 * call is issued. Enforces binding/provider alignment, that only Null returns
 * "direct", and verifies catalogDigest and workspaceRevision on managed
 * handles. Returns a frozen copy containing only spec fields.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla AcquireInvokeAndNegotiateCatalog
export function validateToolsSandboxAcquired(
    providerId: string,
    request: ToolsSandboxAcquireRequest,
    acquired: ToolsSandboxAcquired,
): ToolsSandboxAcquired {
    if (!request || typeof request !== "object") {
        throw new ToolsSandboxError({
            code: "SANDBOX_BINDING_MISSING",
            retryable: false,
            message: "Acquire request is missing.",
        });
    }
    if (providerId !== NULL_TOOLS_SANDBOX_PROVIDER_ID) {
        if (!request.binding || typeof request.binding !== "object") {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Managed provider "${providerId}" requires a non-null binding.`,
            });
        }
        if (request.binding.providerId !== providerId) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Binding providerId "${request.binding.providerId}" does not match provider "${providerId}".`,
            });
        }
    }
    if (!isPlainObject(acquired)) {
        throw invalidInput(`Provider "${providerId}" returned an invalid acquire handle.`);
    }
    const acquiredObj = acquired as Record<string, unknown>;
    const kind = Object.hasOwn(acquiredObj, "kind") ? acquiredObj.kind : undefined;

    // Guard every frozen handle wrapper so an already-aborted
    // signal never enters the provider and always rejects with a transient PROVIDER_UNAVAILABLE.
    const assertSignalNotAborted = (signal: AbortSignal | undefined): void => {
        if (signal?.aborted) {
            throw new ToolsSandboxProviderError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: "aborted before the call",
            });
        }
    };

    if (kind === "direct") {
        assertExactOwnStringKeys(acquiredObj, ALLOWED_DIRECT_HANDLE_KEYS, "Direct acquire handle");
        if (providerId !== NULL_TOOLS_SANDBOX_PROVIDER_ID) {
            throw invalidInput(`Managed provider "${providerId}" cannot return a "direct" sandbox handle.`);
        }
        if (request.binding !== null) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Direct sandbox handle is only valid for null bindings.`,
            });
        }
        const sb = acquiredObj.sandbox as ToolsSandbox | undefined;
        if (!sb || typeof sb.invoke !== "function") {
            throw invalidInput(`Direct sandbox handle is missing invoke().`);
        }
        const frozenSandbox: ToolsSandbox = Object.freeze({
            invoke: async (call: ToolsSandboxCall, signal: AbortSignal) => {
                assertSignalNotAborted(signal);
                return await sb.invoke(call, signal);
            },
        });
        return Object.freeze({ kind: "direct" as const, sandbox: frozenSandbox });
    }

    if (kind === "managed") {
        assertExactOwnStringKeys(acquiredObj, ALLOWED_MANAGED_HANDLE_KEYS, "Managed acquire handle");
        if (providerId === NULL_TOOLS_SANDBOX_PROVIDER_ID) {
            throw invalidInput(`Null provider cannot return a "managed" sandbox handle.`);
        }
        const intent: ToolsSandboxAcquireIntent = request.intent ?? "invoke";
        if (intent !== "invoke" && intent !== "reconcile") {
            throw invalidInput(`Unsupported acquire intent "${String(intent)}"; expected "invoke" or "reconcile".`);
        }
        const startId = acquiredObj.startId;
        const workspaceRevision = acquiredObj.workspaceRevision;
        const catalogDigest = acquiredObj.catalogDigest;
        const sb = acquiredObj.sandbox as ToolsSandboxManaged | undefined;

        if (!isValidToolsSandboxIdentifier(startId)) {
            throw invalidInput(`Managed handle from "${providerId}" is missing a valid startId.`);
        }
        if (!sb || typeof sb.invoke !== "function" || typeof sb.lookup !== "function"
            || typeof sb.cancel !== "function" || typeof sb.readOutput !== "function") {
            throw invalidInput(`Managed handle from "${providerId}" does not implement ToolsSandboxManaged.`);
        }
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Asks, AcceptTools
        if (intent === "reconcile") {
            if (catalogDigest !== null && !isValidToolsSandboxIdentifier(catalogDigest)) {
                throw invalidInput(`Reconcile handle from "${providerId}" returned invalid catalogDigest "${String(catalogDigest)}".`);
            }
            if (workspaceRevision !== null && !isValidToolsSandboxIdentifier(workspaceRevision)) {
                throw invalidInput(`Reconcile handle from "${providerId}" returned invalid workspaceRevision "${String(workspaceRevision)}".`);
            }
            const frozenReconcileSandbox: ToolsSandboxManaged = Object.freeze({
                invoke: async () => {
                    throw invalidInput(`Cannot call invoke() on a reconcile-intent handle from "${providerId}".`);
                },
                lookup: async (ref: ToolsSandboxCallRef, signal: AbortSignal) => {
                    assertSignalNotAborted(signal);
                    return await sb.lookup(ref, signal);
                },
                cancel: async (ref: ToolsSandboxCallRef, signal: AbortSignal) => {
                    assertSignalNotAborted(signal);
                    return await sb.cancel(ref, signal);
                },
                readOutput: async (handle: string, offset: number, limit: number, signal: AbortSignal) => {
                    assertSignalNotAborted(signal);
                    return await sb.readOutput(handle, offset, limit, signal);
                },
            });
            return Object.freeze({
                kind: "managed" as const,
                sandbox: frozenReconcileSandbox,
                startId,
                workspaceRevision: workspaceRevision as string | null,
                catalogDigest: catalogDigest as string | null,
            });
        }
        if (catalogDigest !== request.catalog.digest) {
            throw new ToolsSandboxProviderError({
                code: "CATALOG_MISMATCH",
                retryable: false,
                message: `Provider "${providerId}" returned catalogDigest "${String(catalogDigest)}" but "${request.catalog.digest}" was requested.`,
            });
        }
        const expectedRevision = request.workspace ? request.workspace.revision : null;
        if (workspaceRevision !== expectedRevision) {
            throw new ToolsSandboxProviderError({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: `Provider "${providerId}" returned workspaceRevision "${String(workspaceRevision)}" but "${String(expectedRevision)}" was requested.`,
            });
        }
        const frozenSandbox: ToolsSandboxManaged = Object.freeze({
            invoke: async (call: ToolsSandboxManagedCall, signal: AbortSignal) => {
                assertSignalNotAborted(signal);
                return await sb.invoke(call, signal);
            },
            lookup: async (ref: ToolsSandboxCallRef, signal: AbortSignal) => {
                assertSignalNotAborted(signal);
                return await sb.lookup(ref, signal);
            },
            cancel: async (ref: ToolsSandboxCallRef, signal: AbortSignal) => {
                assertSignalNotAborted(signal);
                return await sb.cancel(ref, signal);
            },
            readOutput: async (handle: string, offset: number, limit: number, signal: AbortSignal) => {
                assertSignalNotAborted(signal);
                return await sb.readOutput(handle, offset, limit, signal);
            },
            ...(typeof sb.exchangeScript === "function" ? {
                exchangeScript: async (message: ToolsSandboxScriptMessage & { readonly ref: ToolsSandboxCallRef }, signal: AbortSignal) => {
                    assertSignalNotAborted(signal);
                    return await sb.exchangeScript!(message, signal);
                },
            } : {}),
            ...(typeof sb.moveToBackground === "function" ? {
                moveToBackground: async (callIds: readonly string[], signal: AbortSignal) => {
                    assertSignalNotAborted(signal);
                    await sb.moveToBackground!(callIds, signal);
                },
            } : {}),
        });
        return Object.freeze({
            kind: "managed" as const,
            sandbox: frozenSandbox,
            startId,
            workspaceRevision: expectedRevision,
            catalogDigest: request.catalog.digest,
        });
    }

    throw invalidInput(`Provider "${providerId}" returned unknown acquire kind "${String(kind)}".`);
}

/**
 * Validate a managed call envelope before execution: callId matches ref.callId,
 * turnId is null or a valid identifier, leaseEpoch >= 1
 * (1-based channel epoch convention), executionClass is read|write, and
 * ref.inputHash matches the RFC 8785 SHA-256 digest of { name, arguments }.
 */
export function validateManagedCallEnvelope(call: ToolsSandboxManagedCall): void {
    if (!call || typeof call !== "object" || !call.ref || typeof call.ref !== "object") {
        throw invalidInput("Managed tool call must carry a valid ref.");
    }
    const callId = call.callId;
    const ref = call.ref;
    if (!isValidToolsSandboxIdentifier(callId) || callId !== ref.callId) {
        throw invalidInput("Managed tool call.callId must match call.ref.callId.");
    }
    if (!Object.hasOwn(ref, "turnId") || (ref.turnId !== null && !isValidToolsSandboxIdentifier(ref.turnId))) {
        throw invalidInput("Managed call ref.turnId must be null or a valid identifier.");
    }
    if (call.executionClass !== "read" && call.executionClass !== "write") {
        throw invalidInput(`Invalid managed executionClass: ${String(call.executionClass)}.`);
    }
    if (!ref.member || (ref.member.role !== "agent" && ref.member.role !== "control")
        || !Number.isSafeInteger(ref.member.leaseEpoch) || ref.member.leaseEpoch < 1
        || !isValidToolsSandboxIdentifier(ref.member.sessionId)
        || !isValidToolsSandboxIdentifier(ref.member.lifetimeId)) {
        throw invalidInput("Managed call ref.member is invalid (leaseEpoch must be an integer >= 1).");
    }
    if (!isValidToolsSandboxIdentifier(ref.allocationId)
        || !isValidToolsSandboxIdentifier(ref.startId)
        || !isValidToolsSandboxIdentifier(ref.sourceCallId)) {
        throw invalidInput("Managed call ref identity fields must be valid identifiers.");
    }
    const expectedHash = computeToolsSandboxInputHash(call.name, call.arguments);
    if (ref.inputHash !== expectedHash) {
        throw invalidInput("Managed call ref.inputHash does not match canonical { name, arguments }.");
    }
}

export interface AssertCallRefMatchesHandleOptions {
    /**
     * - "invoke" (default): requires exact member, role, lifetime, epoch, allocation, and startId.
     * - "lookup": requires exact member, role, lifetime, allocation, and ref.member.leaseEpoch <= member.leaseEpoch (prior startId allowed so lookup can return unknown).
     * - "cancel": requires exact member, role, lifetime, allocation, ref.member.leaseEpoch <= member.leaseEpoch, and exact startId.
     */
    mode?: "invoke" | "lookup" | "cancel";
}

/**
 * Verify that a call ref belongs to the exact handle's allocation, member,
 * lifetime, role, epoch, and startId before invoking, looking up, or cancelling.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Send
// TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Cancels
export function assertCallRefMatchesHandle(
    ref: ToolsSandboxCallRef,
    binding: Pick<ToolsSandboxBinding, "allocationId">,
    member: ToolsSandboxMember,
    handle: Pick<ToolsSandboxManagedHandle, "startId">,
    options: AssertCallRefMatchesHandleOptions = {},
): void {
    const mode = options.mode ?? "invoke";
    if (!ref || typeof ref !== "object" || !ref.member || typeof ref.member !== "object") {
        throw invalidInput("Call ref must include a valid member identity.");
    }
    if (ref.allocationId !== binding.allocationId) {
        throw new ToolsSandboxProviderError({
            code: "STALE_EPOCH",
            retryable: false,
            message: `Call ref allocationId "${ref.allocationId}" does not match handle allocation "${binding.allocationId}".`,
        });
    }
    if (ref.member.sessionId !== member.sessionId
        || ref.member.lifetimeId !== member.lifetimeId
        || ref.member.role !== member.role) {
        throw new ToolsSandboxProviderError({
            code: "STALE_EPOCH",
            retryable: false,
            message: "Call ref member identity does not match the authorized channel handle.",
        });
    }
    if (mode === "invoke") {
        if (ref.member.leaseEpoch !== member.leaseEpoch) {
            throw new ToolsSandboxProviderError({
                code: "STALE_EPOCH",
                retryable: false,
                message: `Call ref leaseEpoch ${ref.member.leaseEpoch} does not match handle leaseEpoch ${member.leaseEpoch}.`,
            });
        }
        if (ref.startId !== handle.startId) {
            throw new ToolsSandboxProviderError({
                code: "START_CHANGED",
                retryable: false,
                message: `Call ref startId "${ref.startId}" does not match handle startId "${handle.startId}".`,
            });
        }
        return;
    }

    // Recovery ("lookup" or "cancel"): a newer epoch handle on the same channel may
    // inspect or cancel calls from its own or an earlier epoch, never a future epoch.
    if (ref.member.leaseEpoch > member.leaseEpoch) {
        throw new ToolsSandboxProviderError({
            code: "STALE_EPOCH",
            retryable: false,
            message: `Call ref leaseEpoch ${ref.member.leaseEpoch} exceeds handle leaseEpoch ${member.leaseEpoch}.`,
        });
    }
    if (mode === "cancel" && ref.startId !== handle.startId) {
        throw new ToolsSandboxProviderError({
            code: "START_CHANGED",
            retryable: false,
            message: `Call ref startId "${ref.startId}" does not match handle startId "${handle.startId}".`,
        });
    }
}

/** What every managed workspace file call answers on a host other than Linux. */
export const SANDBOXED_SESSION_HOST_MESSAGE = "Sandboxed sessions need a Linux host.";

/**
 * Managed sessions confine their workspace file calls through /proc/self/fd
 * with O_PATH and O_NOFOLLOW, which only Linux has. On any other host they
 * are refused with WORKSPACE_UNSUPPORTED; only sessions without a sandbox
 * keep the earlier real-path checks there.
 */
export function assertSandboxedSessionHost(): void {
    if (process.platform === "linux") return;
    throw new ToolsSandboxError({
        code: "WORKSPACE_UNSUPPORTED",
        retryable: false,
        message: SANDBOXED_SESSION_HOST_MESSAGE,
    });
}

/**
 * Verify that a WorkspaceProvider implements the optional sandbox methods
 * required for managed live folders or named shared retention.
 */
export function validateWorkspaceSandboxCapabilities(
    provider: WorkspaceProvider | null | undefined,
    requirement: "dedicated-folders" | "shared",
): void {
    if (!provider || typeof provider.describeForSandbox !== "function") {
        throw new ToolsSandboxError({
            code: "WORKSPACE_UNSUPPORTED",
            retryable: false,
            message: "WorkspaceProvider does not implement describeForSandbox for managed sandboxes.",
        });
    }
    if (requirement === "shared"
        && (typeof provider.retainForSandbox !== "function" || typeof provider.releaseSandbox !== "function")) {
        throw new ToolsSandboxError({
            code: "WORKSPACE_UNSUPPORTED",
            retryable: false,
            message: "WorkspaceProvider must implement retainForSandbox and releaseSandbox for shared sandboxes.",
        });
    }
}
