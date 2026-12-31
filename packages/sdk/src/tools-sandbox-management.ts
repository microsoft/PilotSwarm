/**
 * PilotSwarm ToolsSandbox Management Service and durable PgSessionCatalog store adapter.
 *
 * Enforces every management rule in the SERVICE (not just the UI):
 *   - Strict input validation (unknown keys refused on every surface) & profile
 *     resolution from the frozen startup provider catalog
 *   - Owner-scoped idempotency receipts (replaying a stopped/deleted receipt
 *     returns original id; replaying a preparing row retries retention; changed
 *     inputs return IDEMPOTENCY_CONFLICT)
 *   - Strict ownership isolation (another owner sees no entry -> 404 NOT_FOUND)
 *   - Optimistic version concurrency (VERSION_CONFLICT)
 *   - Deployment defaults never select a personal shared sandbox; existing
 *     sessions stay pinned when defaults change
 *   - Busy member detach refused (WORKSPACE_BUSY); in-use delete refused
 *     (SANDBOX_IN_USE with details.boundCount); detached sessions never return
 *     to Worker (SANDBOX_DETACHED)
 *   - Retirement requires fleet:admin (respecting adminScope), refuses dedicated
 *     sandboxes, and preserves files
 *   - Named sandbox sessions refuse additional chat writers (FORBIDDEN)
 *   - Host/provider faults never surface to clients as INVALID_INPUT
 *   - Person attribution never includes email, provider, or subject
 */
import type { ToolsSandboxEndedCall } from "./cms.js";
import { randomUUID } from "node:crypto";
import { adminCanAccessResource, type AdminScope } from "../api/src/admin-scope.js";
import type {
    SessionOwnerInfo,
    SessionWorkspace,
    WorkspaceProvider,
} from "./types.js";
import { WORKSPACE_ERROR_CODES } from "./types.js";
import { validateManagedWorkspaceExtraNames, validateWorkspaceText } from "./workspace-check.js";
import { applyWorkspaceDefaults, checkWorkspaceRoot, defaultsRecordOf, resolveWorkspaceDefaults, workspaceDefaultsTarget } from "./workspace.js";
import { releaseDetachedMemberSandboxWorkspaceLeases, retainWorkspaceForSandbox } from "./tools-sandbox-workspace.js";
import {
    DEFAULT_TOOLS_SANDBOX_SELECTION,
    TOOLS_SANDBOX_SERVICE_ERROR_CODES,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    computeToolsSandboxInputHash,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    isValidToolsSandboxIdentifier,
    isValidToolsSandboxOwnerSubject,
    applyToolsSandboxFlag,
    resolveToolsSandboxSelection,
    toolsSandboxFlagRefusal,
    TOOLS_SANDBOX_OFF_NOTICE,
    validateToolsSandboxSelection,
    validateWorkspaceSandboxCapabilities,
    type AdminContributionPrincipal,
    type ToolsSandboxCatalog,
    type ToolsSandboxComputeState,
    type ToolsSandboxDirectory,
    type ToolsSandboxMemberRole,
    buildToolsSandboxProfileSnapshot,
    toPublicToolsSandboxProfile,
    type ToolsSandboxMode,
    type ToolsSandboxProfile,
    type ToolsSandboxPublicProfile,
    type ToolsSandboxProfileSnapshot,
    type ToolsSandboxSelection,
    type ToolsSandboxServiceErrorCode,
    type ToolsSandboxWorkspace,
    TOOLS_SANDBOX_SESSION_OVER_MESSAGE,
} from "./tools-sandbox.js";
import {
    ToolsSandboxProviderRegistry,
    raceWithTimeoutAndSignal,
    type RegisteredToolsSandboxProfile,
    type ToolsSandboxProviderRegistryView,
} from "./null-tools-sandbox.js";
import type { ToolsSandboxControlChannel } from "./tools-sandbox-control.js";
import {
    AdminContributionRegistry,
    type SerializableAdminContribution,
} from "./tools-sandbox-admin.js";

const VALID_SERVICE_ERROR_CODES = new Set<string>(TOOLS_SANDBOX_SERVICE_ERROR_CODES);

/** How long a profile list waits to learn whether the person has a folder for a Windows profile. */
const PROFILE_FOLDER_CHECK_TIMEOUT_MS = 2_000;

// ─── Caller & Attribution Shapes ─────────────────────────────────────────────

export interface ToolsSandboxCallerPrincipal extends Pick<SessionOwnerInfo, "provider" | "subject"> {
    email?: string | null;
    displayName?: string | null;
    isAdmin: boolean;
    adminScope: AdminScope;
    roles: readonly string[];
}

/**
 * Same shape existing PilotSwarm reads use for person attribution
 * (`workflowActorView`): "a person" plus optional display name; never email,
 * sign-in name, provider, or subject.
 */
export interface ToolsSandboxPersonAttribution {
    readonly by: "a person";
    readonly name?: string;
}

export function formatSandboxPerson(displayName?: string | null): ToolsSandboxPersonAttribution {
    const trimmed = typeof displayName === "string" ? displayName.trim() : "";
    const safe = trimmed.length > 0 && !trimmed.includes("@") ? trimmed.slice(0, 200) : "";
    return safe ? { by: "a person", name: safe } : { by: "a person" };
}

export function formatToolsSandboxOwnerId(owner: Pick<SessionOwnerInfo, "provider" | "subject">): string {
    if (!owner || !isValidToolsSandboxIdentifier(owner.provider) || owner.provider.includes(":") || !isValidToolsSandboxOwnerSubject(owner.subject)) {
        throw Object.assign(new Error("An authenticated principal is required."), {
            code: "PORTAL_AUTH_REQUIRED",
            status: 401,
        });
    }
    return `${owner.provider}:${owner.subject}`;
}

// ─── Public Result & View Types ──────────────────────────────────────────────

export type ToolsSandboxMembershipState = "active" | "detaching" | "detached" | "revoked";
export type ToolsSandboxCleanupScope = "session" | "resource" | "workspace" | "sandbox";

/** Provider-neutral public summary of a sandbox's workspace (never leaks internal workspaceRef/sourceRef). */
export interface ToolsSandboxWorkspaceSummary {
    revision: string | null;
    folders: Array<{
        name: string;
        readOnly: boolean;
        /** The one folder directly inside a read-only folder that stays writable. */
        writableSubfolder?: string;
        required: boolean;
    }>;
    workingDirectory: ToolsSandboxDirectory | null;
}

export interface SessionToolsSandboxView {
    /** Without the ID of a Shared sandbox for a viewer who may not act on it. */
    selection: ToolsSandboxSelection | { kind: "shared"; sandboxId?: undefined };
    kind: "null" | "dedicated" | "shared";
    sandboxId?: string | null;
    sandboxName?: string | null;
    profileId: string | null;
    profileRevision: string | null;
    computeState: ToolsSandboxComputeState | null;
    /** The session is over, so its own sandbox never starts again. */
    isOver?: true;
    membershipState: ToolsSandboxMembershipState;
}

/**
 * What a viewer sees of the sandbox of a session. Its ID and its name are only for those who may act on it: the owner
 * and an administrator of all. Everybody else sees that there is one, its profile and its state.
 */
export function sessionToolsSandboxForViewer(
    view: SessionToolsSandboxView | null | undefined,
    owner: { provider: string; subject: string } | null | undefined,
    viewer: { provider?: string | null; subject?: string | null; isAdmin?: boolean; adminScope?: AdminScope } | null | undefined,
): SessionToolsSandboxView | null | undefined {
    if (!view || view.kind === "null" || !owner
        || (viewer?.provider === owner.provider && viewer.subject === owner.subject)
        || adminCanAccessResource(viewer?.isAdmin, viewer?.adminScope)) return view;
    return {
        selection: view.kind === "shared" ? { kind: "shared" } : view.selection,
        kind: view.kind,
        profileId: view.profileId,
        profileRevision: view.profileRevision,
        computeState: view.computeState,
        ...(view.isOver ? { isOver: true as const } : {}),
        membershipState: view.membershipState,
    };
}

export interface ToolsSandboxDefaultsView {
    deployment: ToolsSandboxSelection;
    user: ToolsSandboxSelection | null;
    effective: ToolsSandboxSelection;
}

export interface ToolsSandboxProfilesResult {
    /**
     * The person's "Tool sandboxes" flag. false: new sessions run their tools on the Worker, and `profiles` is
     * empty, except for an administrator, who needs the profiles for the deployment default.
     */
    enabled: boolean;
    /** Only while `enabled` is false: how to turn it on. */
    notice?: string;
    profiles: ToolsSandboxPublicProfile[];
    defaults: ToolsSandboxDefaultsView;
}

export interface ToolsSandboxSummaryView {
    sandboxId: string;
    name: string | null;
    lifetime: ToolsSandboxMode;
    profileId: string;
    profileRevision: string;
    state: ToolsSandboxComputeState;
    version: number;
    workspaceRevision: string | null;
    boundSessionCount: number;
    pendingCleanupCount: number;
    filesPreserved?: boolean;
    filesStatus?: "files kept";
    retiredAt: string | null;
    createdAt: string;
    updatedAt: string;
    owner: ToolsSandboxPersonAttribution;
}

export interface ToolsSandboxMemberView {
    sessionId: string;
    membershipState: ToolsSandboxMembershipState;
    activeCallCount: number;
    hasWriterLease: boolean;
}

export interface ToolsSandboxDetailView {
    sandboxId: string;
    name: string | null;
    lifetime: ToolsSandboxMode;
    profileId: string;
    profileRevision: string;
    profile: ToolsSandboxPublicProfile | null;
    state: ToolsSandboxComputeState;
    version: number;
    workspaceRevision: string | null;
    workspace: ToolsSandboxWorkspaceSummary | null;
    members: ToolsSandboxMemberView[];
    boundSessionIds: string[];
    pendingCleanup: {
        pending: boolean;
        count: number;
    };
    /** The calls of all its sessions that a stop would end now. */
    openCalls: readonly ToolsSandboxEndedCall[];
    filesPreserved?: boolean;
    filesStatus?: "files kept";
    retiredAt: string | null;
    createdAt: string;
    updatedAt: string;
    owner: ToolsSandboxPersonAttribution;
}

export interface ToolsSandboxCreateReceipt {
    sandboxId: string;
    name: string;
    lifetime: "shared";
    profileId: string;
    profileRevision: string;
    state: ToolsSandboxComputeState;
    version: number;
    workspaceRevision: string | null;
    workspace: ToolsSandboxWorkspaceSummary | null;
    replayed: boolean;
    createdAt: string;
    owner: ToolsSandboxPersonAttribution;
}

export interface ToolsSandboxDetachResult {
    sandboxId: string;
    sessionId: string;
    membershipState: "detaching" | "detached";
    version: number;
    permanent: true;
}

export interface ToolsSandboxDeleteResult {
    sandboxId: string;
    state: "deleting" | "deleted";
    version: number;
    cleanupPending: boolean;
}

export type { ToolsSandboxEndedCall };

export interface ToolsSandboxComputeStopResult {
    sandboxId: string;
    state: "stopping" | "stopped";
    version: number;
    stopped: boolean;
    alreadyStopped: boolean;
    cleanupPending: boolean;
    filesPreserved: true;
    scratchCleared: true;
    /** Everything that this stop ends: the calls of all sessions in the sandbox that still ran, or whose command did. */
    endedCalls: readonly ToolsSandboxEndedCall[];
    warning: string;
}

export interface ToolsSandboxRestartResult {
    sandboxId: string;
    /** `running`; `starting` if the start takes longer than the call stays open. */
    state: ToolsSandboxComputeState;
    version: number;
    /** What the restart ended, as in the answer of a stop. */
    endedCalls: readonly ToolsSandboxEndedCall[];
}

export interface ToolsSandboxRetireResult {
    sandboxId: string;
    name: string | null;
    owner: ToolsSandboxPersonAttribution;
    state: ToolsSandboxComputeState;
    version: number;
    affectedSessions: Array<{
        sessionId: string;
        membershipState: ToolsSandboxMembershipState;
    }>;
    filesPreserved: boolean;
    retired: boolean;
    retiredAt: string | null;
}

export interface SetToolsSandboxDefaultResult extends ToolsSandboxDefaultsView {
    scope: "user" | "deployment";
}

export interface ListAdminContributionsResult {
    contributions: readonly SerializableAdminContribution[];
}

export interface InvokeAdminOperationResult {
    result: unknown;
}

// ─── Input Types ─────────────────────────────────────────────────────────────

export interface CreateToolsSandboxInput {
    name: string;
    profileId: string;
    workspace?: SessionWorkspace | { root: string; folder?: string } | null;
    idempotencyKey: string;
}

export interface SetToolsSandboxDefaultInput {
    scope: "user" | "deployment";
    selection: ToolsSandboxSelection | null;
}

export interface DetachToolsSandboxSessionInput {
    sandboxId: string;
    sessionId: string;
    version: number;
}

export interface DeleteToolsSandboxInput {
    sandboxId: string;
    version: number;
}

export interface StopToolsSandboxComputeInput {
    sandboxId: string;
    version: number;
    originatingSessionId?: string;
}

export interface RestartToolsSandboxInput {
    sessionId: string;
    /** Only wake it: a sandbox that runs or starts stays as it is, and no command ends. */
    onlyIfStopped?: boolean;
    originatingSessionId?: string;
}

export interface RetireToolsSandboxInput {
    sandboxId: string;
    version: number;
    dryRun?: boolean;
    reason?: string;
}

export interface InvokeAdminOperationInput {
    operation: string;
    input?: Record<string, unknown>;
}

// ─── Narrow Store Seam (matches the CMS operations) ─────────────────────

export interface StoredToolsSandboxRecord {
    /** The session of this Dedicated sandbox can run no turn any more. */
    overAt?: Date | null;
    sandboxId: string;
    ownerId: string;
    ownerDisplayName?: string | null;
    lifetime: ToolsSandboxMode;
    name: string | null;
    providerId: string;
    profileId: string;
    profileRevision: string;
    profileSnapshot?: ToolsSandboxProfileSnapshot | null;
    workspaceRef: string | null;
    workspaceRevision: string | null;
    workspaceSpec: SessionWorkspace | null;
    workspaceSummary?: ToolsSandboxWorkspaceSummary | null;
    /** Opaque reservation key minted in CMS; passed only to retainForSandbox, never surfaced in views or logs. */
    reservationKey?: string | null;
    computeState: ToolsSandboxComputeState;
    allocationId: string | null;
    version: number;
    retiredAt: string | null;
    filesPreserved?: boolean;
    createdAt: string;
    updatedAt: string;
    deletedAt: string | null;
    boundSessionCount?: number;
    pendingCleanupCount?: number;
}

export interface StoredSessionSandboxBindingRecord {
    sessionId: string;
    lifetimeId: string;
    kind: "null" | "dedicated" | "shared";
    sandboxId: string | null;
    membershipState: ToolsSandboxMembershipState;
    acquireAttempted: boolean;
    revocationReason: "deleted" | "detached" | "retired" | null;
    activeCallCount?: number;
    hasWriterLease?: boolean;
}

export interface StoredToolsSandboxCleanupItem {
    scope: ToolsSandboxCleanupScope;
    sandboxId: string;
    sessionId?: string | null;
    lifetimeId?: string | null;
    allocationId?: string | null;
    status: "pending" | "in_progress" | "completed";
}

export interface ToolsSandboxManagementStore {
    reserveSharedToolsSandbox(req: {
        owner: SessionOwnerInfo;
        requestKey: string;
        inputHash: string;
        name: string;
        providerId: string;
        profileId: string;
        profileRevision: string;
        profileSnapshot?: ToolsSandboxProfileSnapshot | null;
        workspaceSpec: SessionWorkspace | null;
    }): Promise<{ replayed: boolean; sandbox: StoredToolsSandboxRecord }>;

    completeSharedToolsSandboxRetention(req: {
        sandboxId: string;
        workspaceRef: string;
        workspaceRevision: string | null;
        workspaceSummary?: ToolsSandboxWorkspaceSummary | null;
        keptBy?: string;
        keptExtras?: Record<string, { root: string; folder?: string; away?: true }>;
    }): Promise<StoredToolsSandboxRecord>;

    abortSharedToolsSandboxPreparation(req: {
        sandboxId: string;
    }): Promise<void>;

    listToolsSandboxes(req: {
        ownerId: string;
        includeDeleted?: boolean;
    }): Promise<StoredToolsSandboxRecord[]>;

    getToolsSandbox(sandboxId: string): Promise<StoredToolsSandboxRecord | null>;

    listToolsSandboxMembers(sandboxId: string): Promise<StoredSessionSandboxBindingRecord[]>;

    listToolsSandboxOpenCalls(sandboxId: string): Promise<readonly ToolsSandboxEndedCall[]>;

    listToolsSandboxCleanup(sandboxId: string): Promise<StoredToolsSandboxCleanupItem[]>;

    detachToolsSandboxSession(req: {
        sandboxId: string;
        sessionId: string;
        ownerId: string;
        expectedVersion: number;
    }): Promise<{
        sandbox: StoredToolsSandboxRecord;
        binding: StoredSessionSandboxBindingRecord;
    }>;

    deleteToolsSandbox(req: {
        sandboxId: string;
        ownerId: string;
        expectedVersion: number;
    }): Promise<{
        sandbox: StoredToolsSandboxRecord;
        cleanupPending: boolean;
    }>;

    requestToolsSandboxComputeStop?(req: {
        sandboxId: string;
        expectedVersion: number;
        ownerId?: string | null;
        isAdmin?: boolean;
    }): Promise<{
        sandbox: StoredToolsSandboxRecord;
        stopped: boolean;
        cleanupEnqueued: boolean;
        endedCalls: readonly ToolsSandboxEndedCall[];
    }>;

    retireToolsSandbox(req: {
        sandboxId: string;
        expectedVersion: number;
        reason?: string;
    }): Promise<{
        sandbox: StoredToolsSandboxRecord;
        affectedSessions: Array<{ sessionId: string; membershipState: ToolsSandboxMembershipState }>;
    }>;

    getToolsSandboxDefault(req: {
        scope: "deployment" | "user";
        ownerId?: string;
    }): Promise<ToolsSandboxSelection | null>;

    setToolsSandboxDefault(req: {
        scope: "deployment" | "user";
        ownerId?: string;
        selection: ToolsSandboxSelection | null;
        updatedBy?: string | null;
    }): Promise<void>;

    resolveEffectiveToolsSandboxSelection(req: {
        ownerId: string;
        explicit?: ToolsSandboxSelection;
    }): Promise<ToolsSandboxSelection>;

    /** The "Tool sandboxes" flag for this person. null: it could not be read. */
    isToolsSandboxEnabled(owner: Pick<SessionOwnerInfo, "provider" | "subject">): Promise<boolean | null>;

    getSessionSandboxBinding(sessionId: string): Promise<StoredSessionSandboxBindingRecord | null>;

    requireSessionSandboxBinding(sessionId: string): Promise<StoredSessionSandboxBindingRecord>;

    /** Required check whether a session row exists (so callers distinguish missing binding from unknown sessionId). */
    hasSessionRow(sessionId: string): Promise<boolean>;

    bindSessionSandbox(req: {
        sessionId: string;
        owner: SessionOwnerInfo;
        selection: ToolsSandboxSelection;
        resolvedProfile?: { providerId: string; profileId: string; profileRevision: string; profileSnapshot?: ToolsSandboxProfileSnapshot | null } | null;
        workspaceSpec?: SessionWorkspace | null;
    }): Promise<{
        binding: StoredSessionSandboxBindingRecord;
        sandbox: StoredToolsSandboxRecord | null;
    }>;

    markSessionDeleted(sessionId: string): Promise<StoredSessionSandboxBindingRecord | null>;

    getToolsSandboxCreationReceipt(
        ownerId: string,
        requestKey: string,
    ): Promise<{ inputHash: string; sandbox: StoredToolsSandboxRecord } | null>;
}

// ─── Real PgSessionCatalog Adapter ──────────────────

function toIsoDate(value: Date | string | null | undefined): string {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "string" && value) return value;
    return new Date().toISOString();
}

function toNullableIsoDate(value: Date | string | null | undefined): string | null {
    if (value == null) return null;
    return value instanceof Date ? value.toISOString() : String(value);
}

function summarizeWorkspace(workspace: ToolsSandboxWorkspace | null | undefined): ToolsSandboxWorkspaceSummary | null {
    if (!workspace) return null;
    return {
        revision: workspace.revision ?? null,
        folders: (workspace.folders ?? []).map((f) => ({
            name: f.name,
            readOnly: Boolean(f.readOnly),
            ...(f.writableSubfolder ? { writableSubfolder: f.writableSubfolder } : {}),
            required: Boolean(f.required),
        })),
        workingDirectory: workspace.workingDirectory
            ? { folder: workspace.workingDirectory.folder, relativePath: workspace.workingDirectory.relativePath }
            : null,
    };
}

function unpackWorkspaceSpecColumn(raw: any): {
    workspaceSpec: SessionWorkspace | null;
    workspaceSummary: ToolsSandboxWorkspaceSummary | null;
} {
    if (!raw || typeof raw !== "object") {
        return { workspaceSpec: null, workspaceSummary: null };
    }
    if ("_workspaceSpec" in raw || "_workspaceSummary" in raw) {
        return {
            workspaceSpec: (raw._workspaceSpec ?? null) as SessionWorkspace | null,
            workspaceSummary: (raw._workspaceSummary ?? null) as ToolsSandboxWorkspaceSummary | null,
        };
    }
    return { workspaceSpec: raw as SessionWorkspace, workspaceSummary: null };
}

function catalogRowToStoredSandbox(row: any): StoredToolsSandboxRecord {
    const { workspaceSpec, workspaceSummary } = unpackWorkspaceSpecColumn(row.workspaceSpec);
    return {
        sandboxId: row.sandboxId,
        ownerId: row.ownerId,
        ownerDisplayName: row.ownerDisplayName ?? null,
        lifetime: row.lifetime,
        name: row.name ?? null,
        providerId: row.providerId,
        profileId: row.profileId,
        profileRevision: row.profileRevision,
        ...(row.profileSnapshot ? { profileSnapshot: row.profileSnapshot } : {}),
        workspaceRef: row.workspaceRef ?? null,
        workspaceRevision: row.workspaceRevision ?? null,
        workspaceSpec,
        workspaceSummary,
        ...(typeof row.reservationKey === "string" && row.reservationKey.length > 0
            ? { reservationKey: row.reservationKey }
            : {}),
        computeState: row.computeState,
        allocationId: row.allocationId ?? null,
        version: Number(row.version),
        retiredAt: toNullableIsoDate(row.retiredAt),
        filesPreserved: Boolean(row.filesPreserved ?? row.files_preserved),
        createdAt: toIsoDate(row.createdAt),
        updatedAt: toIsoDate(row.updatedAt),
        deletedAt: toNullableIsoDate(row.deletedAt),
        overAt: row.overAt ?? null,
        ...(typeof row.boundSessionCount === "number" ? { boundSessionCount: row.boundSessionCount } : {}),
        ...(typeof row.pendingCleanupCount === "number" ? { pendingCleanupCount: row.pendingCleanupCount } : {}),
    };
}

function catalogBindingToStored(row: any): StoredSessionSandboxBindingRecord {
    return {
        sessionId: row.sessionId,
        lifetimeId: row.lifetimeId,
        kind: row.kind,
        sandboxId: row.sandboxId ?? null,
        membershipState: row.membershipState,
        acquireAttempted: Boolean(row.acquireAttempted),
        revocationReason: row.revocationReason ?? null,
        activeCallCount: typeof row.activeCallCount === "number" ? row.activeCallCount : undefined,
        hasWriterLease: typeof row.hasWriterLease === "boolean" ? row.hasWriterLease : undefined,
    };
}

function requireCatalogMethod(catalog: any, methodName: string): (...args: any[]) => Promise<any> {
    if (!catalog || typeof catalog[methodName] !== "function") {
        throw new ToolsSandboxError({
            code: "SANDBOX_BINDING_MISSING",
            retryable: false,
            message: `Session catalog does not support required ToolsSandbox operation "${methodName}".`,
        });
    }
    return catalog[methodName].bind(catalog);
}

/**
 * Durable ToolsSandboxManagementStore backed by PgSessionCatalog
 * (migration 0115 tables). Fails closed when required catalog operations are
 * missing and translates non-owner access on point operations to 404 NOT_FOUND
 * so another owner never receives an existence oracle.
 */
export class CatalogToolsSandboxManagementStore implements ToolsSandboxManagementStore {
    private readonly _catalog: any;

    constructor(catalog: any) {
        if (!catalog) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: "CatalogToolsSandboxManagementStore requires a started SessionCatalog.",
            });
        }
        this._catalog = catalog;
    }

    async reserveSharedToolsSandbox(req: {
        owner: SessionOwnerInfo;
        requestKey: string;
        inputHash: string;
        name: string;
        providerId: string;
        profileId: string;
        profileRevision: string;
        profileSnapshot?: ToolsSandboxProfileSnapshot | null;
        workspaceSpec: SessionWorkspace | null;
    }): Promise<{ replayed: boolean; sandbox: StoredToolsSandboxRecord }> {
        const fn = requireCatalogMethod(this._catalog, "reserveSharedToolsSandbox");
        const res = await fn(req);
        return { replayed: Boolean(res.replayed), sandbox: catalogRowToStoredSandbox(res.sandbox) };
    }

    async completeSharedToolsSandboxRetention(req: {
        sandboxId: string;
        workspaceRef: string;
        workspaceRevision: string | null;
        workspaceSummary?: ToolsSandboxWorkspaceSummary | null;
        keptBy?: string;
        keptExtras?: Record<string, { root: string; folder?: string; away?: true }>;
    }): Promise<StoredToolsSandboxRecord> {
        const fn = requireCatalogMethod(this._catalog, "completeSharedToolsSandboxRetention");
        const row = await fn({ ...req, workspaceSummary: req.workspaceSummary ?? null });
        const stored = catalogRowToStoredSandbox(row);
        if (req.workspaceSummary !== undefined) stored.workspaceSummary = req.workspaceSummary;
        return stored;
    }

    async abortSharedToolsSandboxPreparation(req: { sandboxId: string }): Promise<void> {
        const fn = requireCatalogMethod(this._catalog, "abortSharedToolsSandboxPreparation");
        await fn(req.sandboxId);
    }

    async listToolsSandboxes(req: { ownerId: string; includeDeleted?: boolean }): Promise<StoredToolsSandboxRecord[]> {
        const fn = requireCatalogMethod(this._catalog, "listToolsSandboxes");
        const rows = await fn(req.ownerId);
        return rows
            .map(catalogRowToStoredSandbox)
            .filter((sb: StoredToolsSandboxRecord) => req.includeDeleted === true || sb.computeState !== "deleted");
    }

    async getToolsSandbox(sandboxId: string): Promise<StoredToolsSandboxRecord | null> {
        const fn = requireCatalogMethod(this._catalog, "getToolsSandbox");
        const row = await fn(sandboxId);
        return row ? catalogRowToStoredSandbox(row) : null;
    }

    async listToolsSandboxMembers(sandboxId: string): Promise<StoredSessionSandboxBindingRecord[]> {
        const fn = requireCatalogMethod(this._catalog, "listToolsSandboxMembers");
        const rows = await fn(sandboxId);
        return rows.map(catalogBindingToStored);
    }

    async listToolsSandboxOpenCalls(sandboxId: string): Promise<readonly ToolsSandboxEndedCall[]> {
        return await requireCatalogMethod(this._catalog, "listToolsSandboxOpenCalls")(sandboxId);
    }

    async listToolsSandboxCleanup(sandboxId: string): Promise<StoredToolsSandboxCleanupItem[]> {
        const fn = requireCatalogMethod(this._catalog, "listToolsSandboxPendingCleanup");
        return fn(sandboxId);
    }

    async detachToolsSandboxSession(req: {
        sandboxId: string;
        sessionId: string;
        ownerId: string;
        expectedVersion: number;
    }): Promise<{ sandbox: StoredToolsSandboxRecord; binding: StoredSessionSandboxBindingRecord }> {
        const pre = await this.getToolsSandbox(req.sandboxId);
        if (!pre || pre.ownerId !== req.ownerId || pre.lifetime !== "shared") {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        try {
            const fn = requireCatalogMethod(this._catalog, "detachToolsSandboxSession");
            const res = await fn(req);
            return {
                sandbox: catalogRowToStoredSandbox(res.sandbox),
                binding: catalogBindingToStored(res.binding),
            };
        } catch (err: any) {
            if (isToolsSandboxError(err) && err.code === "FORBIDDEN") {
                throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
            }
            throw err;
        }
    }

    async deleteToolsSandbox(req: {
        sandboxId: string;
        ownerId: string;
        expectedVersion: number;
    }): Promise<{ sandbox: StoredToolsSandboxRecord; cleanupPending: boolean }> {
        const pre = await this.getToolsSandbox(req.sandboxId);
        if (!pre || pre.ownerId !== req.ownerId || pre.lifetime !== "shared") {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        try {
            const fn = requireCatalogMethod(this._catalog, "deleteToolsSandbox");
            const res = await fn(req);
            const sandbox = catalogRowToStoredSandbox(res.sandbox);
            return { sandbox, cleanupPending: sandbox.computeState === "deleting" };
        } catch (err: any) {
            if (isToolsSandboxError(err) && err.code === "FORBIDDEN") {
                throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
            }
            if (isToolsSandboxError(err) && err.code === "SANDBOX_IN_USE" && err.details?.boundCount === undefined) {
                const members = await this.listToolsSandboxMembers(req.sandboxId);
                const boundCount = members.filter((m) => m.membershipState === "active" || m.membershipState === "detaching").length;
                throw new ToolsSandboxError({
                    code: "SANDBOX_IN_USE",
                    retryable: err.retryable === true,
                    ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
                    message: err.message,
                    details: { boundCount },
                });
            }
            throw err;
        }
    }

    async requestToolsSandboxComputeStop(req: {
        sandboxId: string;
        expectedVersion: number;
        ownerId?: string | null;
        isAdmin?: boolean;
    }): Promise<{
        sandbox: StoredToolsSandboxRecord;
        stopped: boolean;
        cleanupEnqueued: boolean;
        endedCalls: readonly ToolsSandboxEndedCall[];
    }> {
        const fn = requireCatalogMethod(this._catalog, "requestToolsSandboxComputeStop");
        const res = await fn(req);
        return {
            sandbox: catalogRowToStoredSandbox(res.sandbox),
            stopped: Boolean(res.stopped),
            cleanupEnqueued: Boolean(res.cleanupEnqueued),
            endedCalls: Array.isArray(res.endedCalls) ? res.endedCalls : [],
        };
    }

    async retireToolsSandbox(req: {
        sandboxId: string;
        expectedVersion: number;
        reason?: string;
    }): Promise<{
        sandbox: StoredToolsSandboxRecord;
        affectedSessions: Array<{ sessionId: string; membershipState: ToolsSandboxMembershipState }>;
    }> {
        const pre = await this.getToolsSandbox(req.sandboxId);
        if (!pre) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        const fn = requireCatalogMethod(this._catalog, "retireToolsSandbox");
        const res = await fn({
            sandboxId: req.sandboxId,
            expectedVersion: req.expectedVersion,
            reason: req.reason ?? null,
        });
        const affectedSessions = Array.isArray(res.affectedSessions)
            ? res.affectedSessions.map((m: any) => ({
                sessionId: String(m.sessionId),
                membershipState: m.membershipState as ToolsSandboxMembershipState,
            }))
            : [];
        return {
            sandbox: catalogRowToStoredSandbox(res.sandbox),
            affectedSessions,
        };
    }

    async getToolsSandboxDefault(req: { scope: "deployment" | "user"; ownerId?: string }): Promise<ToolsSandboxSelection | null> {
        const fn = requireCatalogMethod(this._catalog, "getToolsSandboxDefault");
        return fn(req.scope, req.ownerId ?? null);
    }

    async setToolsSandboxDefault(req: {
        scope: "deployment" | "user";
        ownerId?: string;
        selection: ToolsSandboxSelection | null;
        updatedBy?: string | null;
    }): Promise<void> {
        if (req.scope === "user" && req.selection === null) {
            const fn = requireCatalogMethod(this._catalog, "clearUserToolsSandboxDefault");
            await fn(req.ownerId);
            return;
        }
        const fn = requireCatalogMethod(this._catalog, "setToolsSandboxDefault");
        await fn({
            scope: req.scope,
            ownerId: req.ownerId ?? null,
            selection: req.selection!,
            updatedBy: req.updatedBy ?? null,
        });
    }

    async resolveEffectiveToolsSandboxSelection(req: {
        ownerId: string;
        explicit?: ToolsSandboxSelection;
    }): Promise<ToolsSandboxSelection> {
        const fn = requireCatalogMethod(this._catalog, "resolveEffectiveToolsSandboxSelection");
        return fn({
            ownerId: req.ownerId,
            explicit: req.explicit,
        });
    }

    async isToolsSandboxEnabled(owner: Pick<SessionOwnerInfo, "provider" | "subject">): Promise<boolean | null> {
        return requireCatalogMethod(this._catalog, "isToolsSandboxEnabled")(owner);
    }

    async getSessionSandboxBinding(sessionId: string): Promise<StoredSessionSandboxBindingRecord | null> {
        const fn = requireCatalogMethod(this._catalog, "getSessionSandboxBinding");
        const row = await fn(sessionId);
        return row ? catalogBindingToStored(row) : null;
    }

    async requireSessionSandboxBinding(sessionId: string): Promise<StoredSessionSandboxBindingRecord> {
        const fn = requireCatalogMethod(this._catalog, "requireSessionSandboxBinding");
        const row = await fn(sessionId);
        return catalogBindingToStored(row);
    }

    async hasSessionRow(sessionId: string): Promise<boolean> {
        const fn = requireCatalogMethod(this._catalog, "hasSessionRow");
        return Boolean(await fn(sessionId));
    }

    async bindSessionSandbox(req: {
        sessionId: string;
        owner: SessionOwnerInfo;
        selection: ToolsSandboxSelection;
        resolvedProfile?: { providerId: string; profileId: string; profileRevision: string; profileSnapshot?: ToolsSandboxProfileSnapshot | null } | null;
        workspaceSpec?: SessionWorkspace | null;
    }): Promise<{ binding: StoredSessionSandboxBindingRecord; sandbox: StoredToolsSandboxRecord | null }> {
        const existing = await this.requireSessionSandboxBinding(req.sessionId);
        const sandbox = existing.sandboxId ? await this.getToolsSandbox(existing.sandboxId) : null;
        return { binding: existing, sandbox };
    }

    async markSessionDeleted(sessionId: string): Promise<StoredSessionSandboxBindingRecord | null> {
        return this.getSessionSandboxBinding(sessionId);
    }

    async getToolsSandboxCreationReceipt(
        ownerId: string,
        requestKey: string,
    ): Promise<{ inputHash: string; sandbox: StoredToolsSandboxRecord } | null> {
        const fn = requireCatalogMethod(this._catalog, "getToolsSandboxCreationReceipt");
        const row = await fn(ownerId, requestKey);
        if (!row) return null;
        return {
            inputHash: row.inputHash,
            sandbox: catalogRowToStoredSandbox(row.sandbox),
        };
    }
}

/** How long the call of a restart stays open. What it began goes on after that. */
const RESTART_ANSWERS_WITHIN_MS = 120_000;
const RESTART_LOOKS_EVERY_MS = 500;

// ─── Management Service ──────────────────────────────────────────────────────

const ALLOWED_CREATE_KEYS = new Set(["name", "profileId", "workspace", "idempotencyKey"]);
const ALLOWED_SET_DEFAULT_KEYS = new Set(["scope", "selection"]);
const ALLOWED_DETACH_KEYS = new Set(["sandboxId", "sessionId", "version"]);
const ALLOWED_DELETE_KEYS = new Set(["sandboxId", "version"]);
const ALLOWED_STOP_COMPUTE_KEYS = new Set(["sandboxId", "version", "originatingSessionId"]);
const ALLOWED_RESTART_KEYS = new Set(["sessionId", "onlyIfStopped", "originatingSessionId"]);
const ALLOWED_RETIRE_KEYS = new Set(["sandboxId", "version", "dryRun", "reason"]);
const ALLOWED_ACK_KEYS = new Set(["sessionId", "operationId", "callIds", "note", "originatingSessionId"]);
const ALLOWED_INVOKE_ADMIN_KEYS = new Set(["operation", "input"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function invalidInput(message: string): ToolsSandboxError {
    return new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message });
}

function forbidden(message: string): ToolsSandboxError {
    return new ToolsSandboxError({ code: "FORBIDDEN", retryable: false, message });
}

function assertOnlyAllowedKeys(input: unknown, allowed: ReadonlySet<string>, opName: string): Record<string, unknown> {
    if (!isPlainObject(input)) {
        throw invalidInput(`${opName} input must be a plain object.`);
    }
    for (const key of Reflect.ownKeys(input)) {
        if (typeof key !== "string") {
            throw invalidInput(`${opName} input must not contain symbol keys.`);
        }
        if (!allowed.has(key)) {
            throw invalidInput(`Unsupported ${opName} field "${key}".`);
        }
    }
    return input;
}

function requirePositiveIntVersion(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw invalidInput("Expected sandbox version must be a positive integer.");
    }
    return value;
}

interface ToolsSandboxControlHost {
    readonly channel: Pick<ToolsSandboxControlChannel, "startSandbox">;
    readonly resolveContext: (sessionId: string, opts?: { signal?: AbortSignal }) => Promise<{ readonly catalog: ToolsSandboxCatalog; readonly workspace?: ToolsSandboxWorkspace }>;
}

export interface ToolsSandboxManagementServiceOptions {
    store: ToolsSandboxManagementStore;
    providerRegistry: ToolsSandboxProviderRegistry | ToolsSandboxProviderRegistryView;
    workspaceProvider?: WorkspaceProvider | null;
    adminRegistry?: AdminContributionRegistry;
    /** The control channel of this process: a restart starts the sandbox through it. */
    controlHost?: ToolsSandboxControlHost | null;
}

export class ToolsSandboxManagementService {
    private readonly _store: ToolsSandboxManagementStore;
    private readonly _providers: ToolsSandboxProviderRegistryView;
    private readonly _workspaceProvider: WorkspaceProvider | null;
    private readonly _adminRegistry: AdminContributionRegistry;
    private readonly _controlHost: ToolsSandboxControlHost | null;
    /** Whether a profile revision runs on Windows, once its provider has said so. A revision keeps its operating system. */
    private readonly _windowsByRevision = new Map<string, boolean>();

    constructor(options: ToolsSandboxManagementServiceOptions) {
        this._store = options.store;
        this._providers = options.providerRegistry instanceof ToolsSandboxProviderRegistry
            ? options.providerRegistry.asReadOnlyView()
            : options.providerRegistry;
        this._workspaceProvider = options.workspaceProvider ?? null;
        this._adminRegistry = options.adminRegistry ?? new AdminContributionRegistry([]);
        this._controlHost = options.controlHost ?? null;
    }

    get adminRegistry(): AdminContributionRegistry {
        return this._adminRegistry;
    }

    get providerRegistry(): ToolsSandboxProviderRegistryView {
        return this._providers;
    }

    /**
     * List profiles from the trusted provider registry, ensuring host/provider
     * contract violations never surface to clients as 400 INVALID_INPUT.
     */
    private async _captureProfileSnapshot(
        providerId: string,
        profile: ToolsSandboxProfile,
    ): Promise<ToolsSandboxProfileSnapshot> {
        const provider = typeof this._providers?.get === "function"
            ? this._providers.get(providerId)
            : undefined;
        const caps = typeof provider?.getExecutorCapabilities === "function"
            ? await provider.getExecutorCapabilities({ providerId, profileId: profile.profileId, profileRevision: profile.revision })
            : null;
        return buildToolsSandboxProfileSnapshot(profile, caps);
    }

    private async _listTrustedProfiles() {
        try {
            return await this._providers.listProfiles();
        } catch (err: any) {
            if (isToolsSandboxProviderError(err)) throw err;
            throw Object.assign(
                new Error("ToolsSandbox provider catalog returned an invalid profile response."),
                { code: "INTERNAL_ERROR", status: 500 },
            );
        }
    }

    private async _resolveTrustedProfile(profileId: string) {
        if (!isValidToolsSandboxIdentifier(profileId)) {
            throw invalidInput("profileId must be a valid ToolsSandbox identifier.");
        }
        try {
            return await this._providers.resolveProfile(profileId);
        } catch (err: any) {
            if (isToolsSandboxProviderError(err)) throw err;
            throw Object.assign(
                new Error("ToolsSandbox provider catalog failed while resolving profile."),
                { code: "INTERNAL_ERROR", status: 500 },
            );
        }
    }

    private _requirePrincipal(principal: ToolsSandboxCallerPrincipal | null | undefined): {
        principal: ToolsSandboxCallerPrincipal;
        ownerId: string;
        ownerInfo: SessionOwnerInfo;
    } {
        if (!principal || !isValidToolsSandboxIdentifier(principal.provider)
            || !isValidToolsSandboxOwnerSubject(principal.subject)
            || principal.provider.includes(":")
            || principal.provider === "system") {
            throw Object.assign(new Error("An authenticated principal is required."), {
                code: "PORTAL_AUTH_REQUIRED",
                status: 401,
            });
        }
        return {
            principal,
            ownerId: formatToolsSandboxOwnerId(principal),
            ownerInfo: {
                provider: principal.provider,
                subject: principal.subject,
                ...(principal.email ? { email: principal.email } : {}),
                displayName: principal.displayName ?? null,
            },
        };
    }

    private async _buildSessionView(
        binding: StoredSessionSandboxBindingRecord,
        sandbox: StoredToolsSandboxRecord | null,
    ): Promise<SessionToolsSandboxView> {
        if (binding.kind === "null") {
            return {
                selection: { kind: "null" },
                kind: "null",
                sandboxId: null,
                sandboxName: null,
                profileId: null,
                profileRevision: null,
                computeState: null,
                membershipState: binding.membershipState,
            };
        }
        const sb = sandbox ?? (binding.sandboxId ? await this._store.getToolsSandbox(binding.sandboxId) : null);
        if (!sb) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: "Session sandbox binding references a missing sandbox.",
            });
        }
        const selection: ToolsSandboxSelection = binding.kind === "dedicated"
            ? { kind: "dedicated", profileId: sb.profileId }
            : { kind: "shared", sandboxId: sb.sandboxId };
        return {
            selection,
            kind: binding.kind,
            sandboxId: sb.sandboxId,
            sandboxName: sb.name,
            profileId: sb.profileId,
            profileRevision: sb.profileRevision,
            computeState: sb.computeState,
            ...(sb.overAt ? { isOver: true as const } : {}),
            membershipState: binding.membershipState,
        };
    }

    // ── Profiles & Defaults ─────────────────────────────────────────────

    private async _runsOnWindows({ providerId, profile }: RegisteredToolsSandboxProfile): Promise<boolean> {
        const key = JSON.stringify([providerId, profile.profileId, profile.revision]);
        const known = this._windowsByRevision.get(key);
        if (known !== undefined) return known;
        const caps = await this._providers.get(providerId)?.getExecutorCapabilities?.({
            providerId, profileId: profile.profileId, profileRevision: profile.revision,
        });
        const windows = caps?.sandboxOs === "windows";
        // Only an answer is kept, never a pending or failed question: the next list asks again.
        if (caps) this._windowsByRevision.set(key, windows);
        return windows;
    }

    /**
     * Why the workspace provider refuses this person a folder for a Windows profile, or null. Session
     * creation asks the same and stays the real check, so only a refusal that comes in time counts here.
     */
    private async _folderRefusal(entry: RegisteredToolsSandboxProfile, owner: SessionOwnerInfo): Promise<string | null> {
        const { providerId, profile } = entry;
        if (!profile.available) return null;
        let refusal: string | null = null;
        await raceWithTimeoutAndSignal(async (signal) => {
            if (typeof this._workspaceProvider?.defaultFolders !== "function") return;
            if (!await this._runsOnWindows(entry) || signal.aborted) return;
            const sessionId = randomUUID();
            await resolveWorkspaceDefaults(this._workspaceProvider, {
                sessionId,
                rootSessionId: sessionId,
                owner,
                isSystem: false,
                target: workspaceDefaultsTarget({
                    providerId, profileId: profile.profileId, profileRevision: profile.revision, profileSnapshot: { sandboxOs: "windows" },
                }),
            }, {
                timeoutMs: PROFILE_FOLDER_CHECK_TIMEOUT_MS,
                onError: (_message, error) => {
                    if (error?.code !== "WORKSPACE_FORBIDDEN") return;
                    refusal = String(error.message ?? "").trim() || "Your account cannot use this profile. Ask the operator.";
                },
            });
        }, { timeoutMs: PROFILE_FOLDER_CHECK_TIMEOUT_MS }).catch(() => {});
        return refusal;
    }

    async listToolsSandboxProfiles(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        opts?: { agentId?: string | null },
    ): Promise<ToolsSandboxProfilesResult> {
        const { principal: caller, ownerId, ownerInfo } = this._requirePrincipal(principal);
        if (opts?.agentId !== undefined && opts.agentId !== null && !isValidToolsSandboxIdentifier(opts.agentId)) {
            throw invalidInput("agentId must be a non-empty trimmed string when provided.");
        }
        const enabled = await this._store.isToolsSandboxEnabled(ownerInfo);
        if (enabled === null) throw toolsSandboxFlagRefusal(enabled);
        const off = enabled ? {} : { notice: TOOLS_SANDBOX_OFF_NOTICE };
        if (!enabled && !caller.isAdmin) {
            return { enabled, ...off, profiles: [], defaults: await this._defaultsFor(ownerId, enabled) };
        }
        const registered = await this._listTrustedProfiles();
        const [defaults, refusals] = await Promise.all([
            this._defaultsFor(ownerId, enabled),
            Promise.all(registered.map((entry) => this._folderRefusal(entry, ownerInfo))),
        ]);
        return {
            enabled,
            ...off,
            profiles: registered.map((r, index) => {
                const profile = toPublicToolsSandboxProfile(r.profile);
                const unavailableReason = refusals[index];
                return unavailableReason ? { ...profile, available: false, unavailableReason } : profile;
            }),
            defaults,
        };
    }

    async getToolsSandboxDefaults(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
    ): Promise<ToolsSandboxDefaultsView & { enabled: boolean | null }> {
        const { ownerId, ownerInfo } = this._requirePrincipal(principal);
        const enabled = await this._store.isToolsSandboxEnabled(ownerInfo);
        return { enabled, ...await this._defaultsFor(ownerId, enabled) };
    }

    private async _defaultsFor(ownerId: string, enabled: boolean | null): Promise<ToolsSandboxDefaultsView> {
        const [deploymentStored, userStored] = await Promise.all([
            this._store.getToolsSandboxDefault({ scope: "deployment" }),
            this._store.getToolsSandboxDefault({ scope: "user", ownerId }),
        ]);
        const deployment = deploymentStored ?? DEFAULT_TOOLS_SANDBOX_SELECTION;
        const effective = applyToolsSandboxFlag(resolveToolsSandboxSelection({
            userDefault: userStored ?? undefined,
            deploymentDefault: deployment,
        }), enabled, false);
        return { deployment, user: userStored, effective };
    }

    /** A new named sandbox, or a sandbox as personal default, needs the person's "Tool sandboxes" flag. */
    private async _requireEnabled(owner: SessionOwnerInfo): Promise<void> {
        const enabled = await this._store.isToolsSandboxEnabled(owner);
        if (enabled !== true) throw toolsSandboxFlagRefusal(enabled);
    }

    async setToolsSandboxDefault(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        rawInput: SetToolsSandboxDefaultInput,
    ): Promise<SetToolsSandboxDefaultResult> {
        const { principal: caller, ownerId, ownerInfo } = this._requirePrincipal(principal);
        assertOnlyAllowedKeys(rawInput, ALLOWED_SET_DEFAULT_KEYS, "setToolsSandboxDefault");
        const { scope, selection } = rawInput;
        if (scope !== "user" && scope !== "deployment") {
            throw invalidInput(`setToolsSandboxDefault scope must be "user" or "deployment".`);
        }

        if (scope === "deployment") {
            if (!caller.isAdmin) {
                throw forbidden("Setting the deployment toolsSandbox default requires administrator authority (fleet:admin).");
            }
            if (selection === null || selection === undefined) {
                throw invalidInput("Deployment default selection cannot be null; use { kind: \"null\" } for Worker.");
            }
            const validated = validateToolsSandboxSelection(selection);
            if (validated.kind === "shared") {
                throw invalidInput("A deployment default cannot select a personal shared sandbox.");
            }
            if (validated.kind === "dedicated") {
                const resolved = await this._resolveTrustedProfile(validated.profileId);
                if (!resolved.profile.modes.includes("dedicated")) {
                    throw new ToolsSandboxProviderError({
                        code: "PROFILE_UNAVAILABLE",
                        retryable: false,
                        message: `ToolsSandbox profile "${validated.profileId}" does not support dedicated mode.`,
                    });
                }
            }
            await this._store.setToolsSandboxDefault({
                scope: "deployment",
                selection: validated,
                updatedBy: ownerId,
            });
        } else {
            if (selection === null) {
                await this._store.setToolsSandboxDefault({
                    scope: "user",
                    ownerId,
                    selection: null,
                    updatedBy: ownerId,
                });
            } else {
                const validated = validateToolsSandboxSelection(selection);
                if (validated.kind !== "null") await this._requireEnabled(ownerInfo);
                if (validated.kind === "dedicated") {
                    const resolved = await this._resolveTrustedProfile(validated.profileId);
                    if (!resolved.profile.modes.includes("dedicated")) {
                        throw new ToolsSandboxProviderError({
                            code: "PROFILE_UNAVAILABLE",
                            retryable: false,
                            message: `ToolsSandbox profile "${validated.profileId}" does not support dedicated mode.`,
                        });
                    }
                } else if (validated.kind === "shared") {
                    const sandbox = await this._store.getToolsSandbox(validated.sandboxId);
                    if (!sandbox || sandbox.ownerId !== ownerId || sandbox.lifetime !== "shared") {
                        throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
                    }
                    if (sandbox.computeState !== "stopped" && sandbox.computeState !== "running") {
                        throw invalidInput(`Sandbox "${sandbox.sandboxId}" is not available to set as default (state: ${sandbox.computeState}).`);
                    }
                }
                await this._store.setToolsSandboxDefault({
                    scope: "user",
                    ownerId,
                    selection: validated,
                    updatedBy: ownerId,
                });
            }
        }

        const current = await this.getToolsSandboxDefaults(caller);
        return { scope, ...current };
    }

    // ── Named Sandbox Lifecycle ─────────────────────────────────────────

    async createToolsSandbox(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        rawInput: CreateToolsSandboxInput,
        signal?: AbortSignal,
    ): Promise<ToolsSandboxCreateReceipt> {
        const { ownerInfo } = this._requirePrincipal(principal);
        // Strictly allow only { name, profileId, workspace?, idempotencyKey }; client defaults are rejected.
        assertOnlyAllowedKeys(rawInput, ALLOWED_CREATE_KEYS, "createToolsSandbox");
        if (!isValidToolsSandboxIdentifier(rawInput.name)) {
            throw invalidInput("createToolsSandbox name must be a valid ToolsSandbox identifier.");
        }
        if (!isValidToolsSandboxIdentifier(rawInput.profileId)) {
            throw invalidInput("createToolsSandbox profileId must be a valid ToolsSandbox identifier.");
        }
        if (!isValidToolsSandboxIdentifier(rawInput.idempotencyKey)) {
            throw invalidInput("createToolsSandbox requires a valid idempotencyKey.");
        }

        let normalizedWorkspace: SessionWorkspace | null = null;
        if (rawInput.workspace !== undefined && rawInput.workspace !== null) {
            const checked = validateWorkspaceText(rawInput.workspace);
            if (!checked.ok) {
                throw invalidInput(`${checked.code}: ${checked.message}`);
            }
            const managedExtra = validateManagedWorkspaceExtraNames(checked.workspace);
            if (!managedExtra.ok) {
                throw invalidInput(`${managedExtra.code}: ${managedExtra.message}`);
            }
            normalizedWorkspace = checked.workspace;
        }
        const inputHash = computeToolsSandboxInputHash("createToolsSandbox", {
            name: rawInput.name,
            profileId: rawInput.profileId,
            workspace: normalizedWorkspace,
        });

        const replayReceipt = (sb: StoredToolsSandboxRecord): ToolsSandboxCreateReceipt => {
            // Its folders were refused, so it never existed: that is no receipt to show as "created".
            if (!sb.workspaceRef) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_UNAVAILABLE",
                    retryable: false,
                    message: `Sandbox "${rawInput.name}" was not created: an earlier try of this request was refused. Check its folder, then create it under another name.`,
                });
            }
            return {
                sandboxId: sb.sandboxId,
                name: sb.name ?? rawInput.name,
                lifetime: "shared",
                profileId: sb.profileId,
                profileRevision: sb.profileRevision,
                state: sb.computeState,
                version: sb.version,
                workspaceRevision: sb.workspaceRevision,
                workspace: sb.workspaceSummary ?? null,
                replayed: true,
                createdAt: sb.createdAt,
                owner: formatSandboxPerson(sb.ownerDisplayName ?? ownerInfo.displayName),
            };
        };

        // Check existing creation receipt BEFORE profile resolution (no typeof probe)
        // so replaying a finished idempotencyKey returns the original sandbox even if the profile was withdrawn.
        const ownerId = formatToolsSandboxOwnerId(ownerInfo);
        const prior = await this._store.getToolsSandboxCreationReceipt(ownerId, rawInput.idempotencyKey);
        if (prior) {
            if (prior.inputHash !== inputHash) {
                throw new ToolsSandboxError({
                    code: "IDEMPOTENCY_CONFLICT",
                    retryable: false,
                    message: `Idempotency key "${rawInput.idempotencyKey}" was already used with different createToolsSandbox inputs.`,
                });
            }
            if (prior.sandbox.computeState !== "preparing") {
                return replayReceipt(prior.sandbox);
            }
        } else {
            await this._requireEnabled(ownerInfo);
        }

        const resolvedProfile = await this._resolveTrustedProfile(rawInput.profileId);
        if (!resolvedProfile.profile.modes.includes("shared")) {
            throw new ToolsSandboxProviderError({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: `ToolsSandbox profile "${rawInput.profileId}" does not support shared sandboxes.`,
            });
        }

        validateWorkspaceSandboxCapabilities(this._workspaceProvider, "shared");

        const profileSnapshot = await this._captureProfileSnapshot(resolvedProfile.providerId, resolvedProfile.profile);
        // Resolve workspace defaults strictly on the server via WorkspaceProvider.defaultFolders;
        // never swallow defaultFolders failures (fail closed with WORKSPACE_UNAVAILABLE).
        const resolveServerDefaults = async (sandboxId: string, profile: Parameters<typeof workspaceDefaultsTarget>[0]) => {
            if (!this._workspaceProvider || typeof this._workspaceProvider.defaultFolders !== "function") return null;
            let defaults: Awaited<ReturnType<typeof resolveWorkspaceDefaults>> | null = null;
            let defaultsError: string | null = null;
            let refusal: string | null = null;
            const target = workspaceDefaultsTarget(profile);
            try {
                defaults = await resolveWorkspaceDefaults(this._workspaceProvider, {
                    sessionId: sandboxId,
                    rootSessionId: sandboxId,
                    owner: ownerInfo,
                    isSystem: false,
                    target,
                }, {
                    onError: (msg, error) => {
                        defaultsError = msg;
                        if (target.sandboxOs === "windows" && error?.code === "WORKSPACE_FORBIDDEN") refusal = String(error.message);
                    },
                });
            } catch (err) {
                if (isToolsSandboxError(err) || isToolsSandboxProviderError(err)) throw err;
                defaultsError = err instanceof Error ? err.message : String(err);
            }
            if (refusal) throw new ToolsSandboxError({ code: "WORKSPACE_FORBIDDEN", retryable: false, message: refusal });
            if (defaultsError || (!normalizedWorkspace && (!defaults || (!defaults.home && Object.keys(defaults.extra ?? {}).length === 0)))) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_UNAVAILABLE",
                    retryable: true,
                    message: "Default workspace folders could not be resolved for sandbox preparation.",
                });
            }
            return defaults;
        };
        // The clean-up of a sandbox waits for a Worker that has the root of its folder. So a root that nobody has must not get a row.
        if (normalizedWorkspace && !prior && typeof this._workspaceProvider?.listRoots === "function") {
            const known = await checkWorkspaceRoot(this._workspaceProvider, normalizedWorkspace);
            if (!known.ok) {
                throw new ToolsSandboxError(known.code === WORKSPACE_ERROR_CODES.ROOT_UNKNOWN
                    ? { code: "WORKSPACE_NOT_FOUND", retryable: false, message: `The root "${normalizedWorkspace.root}" does not exist here.` }
                    : { code: "WORKSPACE_UNAVAILABLE", retryable: true, message: `The service of the root "${normalizedWorkspace.root}" gives no answer now. Nothing was made. Try again.` });
            }
        }
        // A Windows folder is checked before the name is reserved, so a refusal leaves nothing behind and
        // every retry gets the same answer. A repeated request keeps the profile that it reserved.
        const windowsProfile = prior?.sandbox ?? {
            providerId: resolvedProfile.providerId, profileId: resolvedProfile.profile.profileId,
            profileRevision: resolvedProfile.profile.revision, profileSnapshot,
        };
        const windowsDefaults = windowsProfile.profileSnapshot?.sandboxOs === "windows"
            ? await resolveServerDefaults(rawInput.idempotencyKey, windowsProfile) : undefined;

        const reserved = await this._store.reserveSharedToolsSandbox({
            owner: ownerInfo,
            requestKey: rawInput.idempotencyKey,
            inputHash,
            name: rawInput.name,
            providerId: resolvedProfile.providerId,
            profileId: resolvedProfile.profile.profileId,
            profileRevision: resolvedProfile.profile.revision,
            profileSnapshot,
            workspaceSpec: normalizedWorkspace,
        });

        // If a replay finds a finished (non-preparing) sandbox, return its receipt.
        // If it is still in 'preparing' (from a prior retryable/thrown retention fault),
        // re-run idempotent retention for the exact same sandboxId so the sandbox recovers!
        if (reserved.replayed && reserved.sandbox.computeState !== "preparing") {
            return replayReceipt(reserved.sandbox);
        }

        // Another request with this key can have reserved it meanwhile, under another revision of the profile.
        const reservedProfile = { ...reserved.sandbox, profileSnapshot: reserved.sandbox.profileSnapshot ?? profileSnapshot };
        const serverDefaults = windowsDefaults !== undefined && reservedProfile.profileRevision === windowsProfile.profileRevision
            ? windowsDefaults : await resolveServerDefaults(reserved.sandbox.sandboxId, reservedProfile);
        // Apply defaults through the single canonical applyWorkspaceDefaults decision so
        // skipped defaults (e.g. overlapping the working folder or an explicit extra) never enter retainForSandbox.
        const rawDefaultsRecord = serverDefaults
            ? defaultsRecordOf(applyWorkspaceDefaults(normalizedWorkspace, serverDefaults), Boolean(normalizedWorkspace))
            : null;
        // d8m2: preserve configured default home folder name when Shared is created without an explicit workspace.
        const defaultsRecord = rawDefaultsRecord && !normalizedWorkspace && rawDefaultsRecord.workingFolder && serverDefaults?.home?.name
            ? { ...rawDefaultsRecord, workingFolder: { ...rawDefaultsRecord.workingFolder, name: serverDefaults.home.name } }
            : rawDefaultsRecord;

        // Call the validated retainWorkspaceForSandbox inside try/catch;
        // validate refusal codes and never surface raw host exceptions as 400.
        let retainResult: Awaited<ReturnType<typeof retainWorkspaceForSandbox>>;
        try {
            retainResult = await retainWorkspaceForSandbox(this._workspaceProvider, {
                sandboxId: reserved.sandbox.sandboxId,
                owner: ownerInfo,
                providerId: reserved.sandbox.providerId,
                profileId: reserved.sandbox.profileId,
                profileRevision: reserved.sandbox.profileRevision,
                workspace: normalizedWorkspace,
                defaults: defaultsRecord as any,
                ...(reserved.sandbox.reservationKey ? { reservationKey: reserved.sandbox.reservationKey } : {}),
                signal: signal ?? new AbortController().signal,
            });
        } catch (err) {
            if (isToolsSandboxError(err) || isToolsSandboxProviderError(err)) {
                if (!err.retryable) {
                    await this._store.abortSharedToolsSandboxPreparation({ sandboxId: reserved.sandbox.sandboxId }).catch(() => {});
                }
                throw err;
            }
            // Unexpected host exception: do not abort an uncertain retention hold; map to fixed 500.
            throw Object.assign(new Error("Workspace retention failed."), { code: "INTERNAL_ERROR", status: 500 });
        }

        if (!retainResult || typeof retainResult !== "object" || typeof (retainResult as any).ok !== "boolean") {
            throw Object.assign(new Error("Workspace provider returned an invalid retention response."), {
                code: "INTERNAL_ERROR",
                status: 500,
            });
        }

        if (!retainResult.ok) {
            const rawCode = (retainResult as any).code;
            const rawRetryable = (retainResult as any).retryable;
            const rawMessage = typeof (retainResult as any).message === "string"
                ? (retainResult as any).message
                : "Workspace retention failed.";
            const rawRetryAfter = typeof (retainResult as any).retryAfterMs === "number" && Number.isFinite((retainResult as any).retryAfterMs)
                ? (retainResult as any).retryAfterMs
                : undefined;

            if (typeof rawCode !== "string" || !VALID_SERVICE_ERROR_CODES.has(rawCode) || typeof rawRetryable !== "boolean") {
                throw Object.assign(new Error("Workspace provider returned an unsupported error response."), {
                    code: "INTERNAL_ERROR",
                    status: 500,
                });
            }
            if (!rawRetryable) {
                await this._store.abortSharedToolsSandboxPreparation({ sandboxId: reserved.sandbox.sandboxId }).catch(() => {});
            }
            throw new ToolsSandboxError({
                code: rawCode as ToolsSandboxServiceErrorCode,
                retryable: rawRetryable,
                ...(rawRetryAfter !== undefined ? { retryAfterMs: rawRetryAfter } : {}),
                message: rawMessage,
            });
        }

        const workspaceSummary = summarizeWorkspace(retainResult.workspace);
        const ready = await this._store.completeSharedToolsSandboxRetention({
            sandboxId: reserved.sandbox.sandboxId,
            workspaceRef: retainResult.workspaceRef,
            workspaceRevision: retainResult.workspace ? retainResult.workspace.revision : null,
            workspaceSummary,
            ...(retainResult.root ? { keptBy: retainResult.root } : {}),
            ...(retainResult.folderSpecs ? { keptExtras: Object.fromEntries(retainResult.folderSpecs.filter((spec) => !spec.isWorking)
                .map(({ name, root, folder }) => [name, { root, ...(folder ? { folder } : {}),
                    ...(retainResult.workspace?.folders.some((one) => one.name === name) ? {} : { away: true as const }) }])) } : {}),
        });

        return {
            sandboxId: ready.sandboxId,
            name: ready.name ?? rawInput.name,
            lifetime: "shared",
            profileId: ready.profileId,
            profileRevision: ready.profileRevision,
            state: ready.computeState,
            version: ready.version,
            workspaceRevision: ready.workspaceRevision,
            workspace: workspaceSummary,
            replayed: reserved.replayed,
            createdAt: ready.createdAt,
            owner: formatSandboxPerson(ready.ownerDisplayName ?? ownerInfo.displayName),
        };
    }

    async listToolsSandboxes(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        opts?: { includeDeleted?: boolean },
    ): Promise<{ sandboxes: ToolsSandboxSummaryView[] }> {
        const { ownerId, ownerInfo } = this._requirePrincipal(principal);
        // Single SQL query returns aggregated boundSessionCount & pendingCleanupCount.
        const rows = await this._store.listToolsSandboxes({
            ownerId,
            includeDeleted: opts?.includeDeleted === true,
        });
        const summaries: ToolsSandboxSummaryView[] = rows.map((row) => ({
            sandboxId: row.sandboxId,
            name: row.name,
            lifetime: row.lifetime,
            profileId: row.profileId,
            profileRevision: row.profileRevision,
            state: row.computeState,
            version: row.version,
            workspaceRevision: row.workspaceRevision,
            boundSessionCount: row.boundSessionCount ?? 0,
            pendingCleanupCount: row.pendingCleanupCount ?? 0,
            ...(row.computeState === "deleted" && row.filesPreserved ? { filesPreserved: true, filesStatus: "files kept" as const } : {}),
            retiredAt: row.retiredAt,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            owner: formatSandboxPerson(row.ownerDisplayName ?? ownerInfo.displayName),
        }));
        return { sandboxes: summaries };
    }

    async getToolsSandbox(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        req: { sandboxId: string } | string,
    ): Promise<ToolsSandboxDetailView> {
        const { ownerId, ownerInfo } = this._requirePrincipal(principal);
        const sandboxId = typeof req === "string" ? req : req?.sandboxId;
        if (!isValidToolsSandboxIdentifier(sandboxId)) {
            throw invalidInput("sandboxId must be a valid ToolsSandbox identifier.");
        }
        const row = await this._store.getToolsSandbox(sandboxId);
        // Strict ownership isolation: another owner sees NO entry (404).
        if (!row || row.ownerId !== ownerId) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        // Do not swallow listProfiles failures; propagate PROVIDER_UNAVAILABLE / INTERNAL_ERROR.
        const [members, openCalls, cleanup, profiles] = await Promise.all([
            this._store.listToolsSandboxMembers(row.sandboxId),
            this._store.listToolsSandboxOpenCalls(row.sandboxId),
            this._store.listToolsSandboxCleanup(row.sandboxId),
            this._listTrustedProfiles(),
        ]);
        const rawMatchedProfile = profiles.find((p) => p.profile.profileId === row.profileId)?.profile ?? null;
        const matchedProfile = rawMatchedProfile ? toPublicToolsSandboxProfile(rawMatchedProfile) : null;
        // Omit internal lifetimeId and cleanup scope names from public views.
        const memberViews: ToolsSandboxMemberView[] = members.map((m) => ({
            sessionId: m.sessionId,
            membershipState: m.membershipState,
            activeCallCount: m.activeCallCount ?? 0,
            hasWriterLease: Boolean(m.hasWriterLease),
        }));
        const boundSessionIds = memberViews
            .filter((m) => m.membershipState === "active" || m.membershipState === "detaching")
            .map((m) => m.sessionId);
        return {
            sandboxId: row.sandboxId,
            name: row.name,
            lifetime: row.lifetime,
            profileId: row.profileId,
            profileRevision: row.profileRevision,
            profile: matchedProfile,
            state: row.computeState,
            version: row.version,
            workspaceRevision: row.workspaceRevision,
            workspace: row.workspaceSummary ?? null,
            members: memberViews,
            boundSessionIds,
            pendingCleanup: {
                pending: cleanup.length > 0,
                count: cleanup.length,
            },
            openCalls,
            ...(row.computeState === "deleted" && row.filesPreserved ? { filesPreserved: true, filesStatus: "files kept" as const } : {}),
            retiredAt: row.retiredAt,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            owner: formatSandboxPerson(row.ownerDisplayName ?? ownerInfo.displayName),
        };
    }

    async detachToolsSandboxSession(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        input: DetachToolsSandboxSessionInput,
    ): Promise<ToolsSandboxDetachResult> {
        const { ownerId, ownerInfo } = this._requirePrincipal(principal);
        assertOnlyAllowedKeys(input, ALLOWED_DETACH_KEYS, "detachToolsSandboxSession");
        if (!isValidToolsSandboxIdentifier(input.sandboxId)) {
            throw invalidInput("sandboxId must be a valid ToolsSandbox identifier.");
        }
        if (!isValidToolsSandboxIdentifier(input.sessionId)) {
            throw invalidInput("sessionId must be a valid ToolsSandbox identifier.");
        }
        const expectedVersion = requirePositiveIntVersion(input.version);
        const { sandbox, binding } = await this._store.detachToolsSandboxSession({
            sandboxId: input.sandboxId,
            sessionId: input.sessionId,
            ownerId,
            expectedVersion,
        });
        if (sandbox.workspaceRef) {
            await releaseDetachedMemberSandboxWorkspaceLeases(this._workspaceProvider, {
                sessionId: binding.sessionId,
                sandboxId: sandbox.sandboxId,
                workspaceRef: sandbox.workspaceRef,
                owner: ownerInfo,
                providerId: sandbox.providerId,
                profileId: sandbox.profileId,
                profileRevision: sandbox.profileRevision,
            }).catch(() => {});
        }
        return {
            sandboxId: sandbox.sandboxId,
            sessionId: binding.sessionId,
            membershipState: binding.membershipState === "detaching" ? "detaching" : "detached",
            version: sandbox.version,
            permanent: true,
        };
    }

    async deleteToolsSandbox(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        input: DeleteToolsSandboxInput,
    ): Promise<ToolsSandboxDeleteResult> {
        const { ownerId } = this._requirePrincipal(principal);
        assertOnlyAllowedKeys(input, ALLOWED_DELETE_KEYS, "deleteToolsSandbox");
        if (!isValidToolsSandboxIdentifier(input.sandboxId)) {
            throw invalidInput("sandboxId must be a valid ToolsSandbox identifier.");
        }
        const expectedVersion = requirePositiveIntVersion(input.version);
        const { sandbox, cleanupPending } = await this._store.deleteToolsSandbox({
            sandboxId: input.sandboxId,
            ownerId,
            expectedVersion,
        });
        return {
            sandboxId: sandbox.sandboxId,
            state: sandbox.computeState === "deleted" ? "deleted" : "deleting",
            version: sandbox.version,
            cleanupPending,
        };
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla RequestToolsSandboxComputeStop
    async stopToolsSandboxCompute(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        input: StopToolsSandboxComputeInput,
        signal?: AbortSignal,
    ): Promise<ToolsSandboxComputeStopResult> {
        const { principal: caller, ownerId } = this._requirePrincipal(principal);
        assertOnlyAllowedKeys(input, ALLOWED_STOP_COMPUTE_KEYS, "stopToolsSandboxCompute");
        if (input.originatingSessionId !== undefined && typeof input.originatingSessionId !== "string") {
            throw invalidInput("stopToolsSandboxCompute originatingSessionId must be a string when provided.");
        }
        if (typeof input.originatingSessionId === "string" && input.originatingSessionId.trim().length > 0) {
            throw forbidden(
                "Stopping sandbox compute is a human action and cannot be invoked from an agent session.",
            );
        }
        if (!isValidToolsSandboxIdentifier(input.sandboxId)) {
            throw invalidInput("sandboxId must be a valid ToolsSandbox identifier.");
        }
        const expectedVersion = requirePositiveIntVersion(input.version);

        const sandboxPre = await this._store.getToolsSandbox(input.sandboxId);
        if (!sandboxPre) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        const canAccessAsAdmin = caller.isAdmin && adminCanAccessResource(caller.isAdmin, caller.adminScope, false);
        if (sandboxPre.ownerId !== ownerId && !canAccessAsAdmin) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }

        if (typeof this._store.requestToolsSandboxComputeStop !== "function") {
            throw invalidInput("Stopping sandbox compute is not supported by the configured management store.");
        }
        signal?.throwIfAborted();
        const { sandbox, stopped, cleanupEnqueued, endedCalls } = await this._store.requestToolsSandboxComputeStop({
            sandboxId: input.sandboxId,
            expectedVersion,
            ownerId,
            isAdmin: canAccessAsAdmin,
        });
        const state: "stopping" | "stopped" = sandbox.computeState === "stopped" ? "stopped" : "stopping";
        const one = endedCalls.length === 1;
        const sessions = new Set(endedCalls.map((call) => call.sessionId)).size;
        const ended = endedCalls.length === 0 ? "" : `This stop ends ${endedCalls.length} command${one ? "" : "s"} that still run${one ? "s" : ""}`
            + `${sessions > 1 ? ` in ${sessions} sessions` : ""}: ${endedCalls.map((call) => `${call.toolName} [${call.callId}]`).join(", ")}. `
            + "Each of them can have run completely, partly or not at all. ";
        const warning = `${ended}Mounted workspace folders are preserved. All running processes end. Files outside mounted folders are cleared, unless this type of sandbox keeps a disk of its own.`;
        return {
            sandboxId: sandbox.sandboxId,
            state,
            version: sandbox.version,
            stopped: stopped || state === "stopped",
            alreadyStopped: state === "stopped" && !cleanupEnqueued,
            cleanupPending: state === "stopping",
            filesPreserved: true,
            scratchCleared: true,
            // Only the owner reads what his agents wrote.
            endedCalls: sandboxPre.ownerId === ownerId ? endedCalls : endedCalls.map(({ description: _description, ...call }) => call),
            warning,
        };
    }

    /**
     * Stops the sandbox of a session, waits until the old one is proven gone, and starts it again. A running turn goes on: its
     * command ends, and its next command joins the new start. Nothing about a restart is stored. If this process ends in between,
     * the sandbox stays stopped and starts with the agent's next command, as after any stop. The answer comes within two minutes,
     * whatever is slow: a start that began goes on, and one that did not begin yet does not begin any more.
     */
    async restartToolsSandbox(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        input: RestartToolsSandboxInput,
        /** The lifetime of the session for which the access was checked. */
        allowed: { readonly lifetimeId?: string } = {},
    ): Promise<ToolsSandboxRestartResult> {
        const { principal: human, ownerId } = this._requirePrincipal(principal);
        assertOnlyAllowedKeys(input, ALLOWED_RESTART_KEYS, "restartToolsSandbox");
        const { sessionId, onlyIfStopped = false, ...caller } = input;
        if (typeof sessionId !== "string" || !sessionId) throw invalidInput("restartToolsSandbox requires a sessionId.");
        if (typeof onlyIfStopped !== "boolean") throw invalidInput("restartToolsSandbox onlyIfStopped must be true or false.");
        const answersBy = Date.now() + RESTART_ANSWERS_WITHIN_MS;
        let timeoutMessage = "The old sandbox did not end within 2 minutes. When it has ended, the sandbox starts with the agent's next command.";

        return raceWithTimeoutAndSignal(async (signal) => {
            const binding = await this._store.getSessionSandboxBinding(sessionId);
            signal.throwIfAborted();
            // The session was made again with the same ID after the access was checked.
            const isAnother = Boolean(allowed.lifetimeId) && binding?.lifetimeId !== allowed.lifetimeId;
            if (!binding?.sandboxId || isAnother) throw Object.assign(new Error("This session has no sandbox."), { code: "NOT_FOUND", status: 404 });
            // A detached session must not stop the sandbox of the others.
            if (binding.membershipState !== "active") {
                throw new ToolsSandboxError({ code: "SANDBOX_DETACHED", retryable: false, message: "This session was detached from its sandbox." });
            }
            const { sandboxId, lifetimeId } = binding;
            if ((await this._store.getToolsSandbox(sandboxId))?.overAt) {
                throw new ToolsSandboxError({ code: "SANDBOX_DETACHED", retryable: false, message: TOOLS_SANDBOX_SESSION_OVER_MESSAGE });
            }
            const host = this._controlHost;
            if (!host) throw invalidInput("This process cannot start a sandbox.");
            const stop = async () => {
                signal.throwIfAborted();
                const sandbox = await this._store.getToolsSandbox(sandboxId);
                signal.throwIfAborted();
                return this.stopToolsSandboxCompute(principal, { ...caller, sandboxId, version: sandbox?.version ?? 1 }, signal);
            };
            // It can change between the two calls, for example because it just started: once more with the new version.
            const wake = async () => {
                // As for a stop: a person decides when a sandbox costs money.
                if (typeof caller.originatingSessionId === "string" && caller.originatingSessionId.trim()) {
                    throw forbidden("Waking a sandbox is a human action and cannot be invoked from an agent session.");
                }
                const sandbox = await this._store.getToolsSandbox(sandboxId);
                // The same people as for a stop. Nothing here stops anything, so an agent who was faster keeps its commands.
                if (!sandbox || (sandbox.ownerId !== ownerId && !(human.isAdmin && adminCanAccessResource(human.isAdmin, human.adminScope, false)))) {
                    throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
                }
                return { endedCalls: [] };
            };
            const { endedCalls } = onlyIfStopped ? await wake()
                : await stop().catch((error) => { if (error?.code !== "VERSION_CONFLICT") throw error; return stop(); });

            signal.throwIfAborted();
            while ((await this._store.getToolsSandbox(sandboxId))?.computeState === "stopping") {
                await new Promise((resolve) => setTimeout(resolve, RESTART_LOOKS_EVERY_MS));
                signal.throwIfAborted();
            }
            signal.throwIfAborted();
            if (onlyIfStopped) {
                const { computeState, version } = (await this._store.getToolsSandbox(sandboxId))!;
                if (computeState === "running") return { sandboxId, state: computeState, version, endedCalls };
            }
            timeoutMessage = "The old sandbox ended, but its folders were not ready within 2 minutes. The sandbox starts with the agent's next command.";
            const { catalog, workspace } = await host.resolveContext(sessionId, { signal });
            signal.throwIfAborted();

            // Leave one polling interval for the final read. A slow start continues without a second read when it finishes.
            timeoutMessage = "The sandbox was asked to start. Its state could not be confirmed within 2 minutes. Check its state before trying again.";
            let timer: ReturnType<typeof setTimeout> | undefined;
            const readSoon = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, Math.max(0, answersBy - Date.now() - RESTART_LOOKS_EVERY_MS));
            });
            try {
                await Promise.race([host.channel.startSandbox({ sessionId, expected: { lifetimeId, sandboxId }, catalog, workspace: workspace ?? null }), readSoon]);
            } finally {
                clearTimeout(timer);
            }
            signal.throwIfAborted();
            const { computeState, version } = (await this._store.getToolsSandbox(sandboxId))!;
            return { sandboxId, state: computeState, version, endedCalls };
        }, {
            timeoutMs: RESTART_ANSWERS_WITHIN_MS,
            makeTimeoutError: () => new ToolsSandboxError({ code: "SANDBOX_BUSY", retryable: true, message: timeoutMessage }),
        });
    }

    async retireToolsSandbox(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        input: RetireToolsSandboxInput,
    ): Promise<ToolsSandboxRetireResult> {
        const { principal: caller, ownerId } = this._requirePrincipal(principal);
        if (!caller.isAdmin) {
            throw forbidden("Retiring a tools sandbox requires administrator authority (fleet:admin).");
        }
        assertOnlyAllowedKeys(input, ALLOWED_RETIRE_KEYS, "retireToolsSandbox");
        if (!isValidToolsSandboxIdentifier(input.sandboxId)) {
            throw invalidInput("sandboxId must be a valid ToolsSandbox identifier.");
        }
        if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") {
            throw invalidInput("retireToolsSandbox dryRun must be a boolean.");
        }
        if (input.reason !== undefined && typeof input.reason !== "string") {
            throw invalidInput("retireToolsSandbox reason must be a string.");
        }
        const expectedVersion = requirePositiveIntVersion(input.version);

        const sandboxPre = await this._store.getToolsSandbox(input.sandboxId);
        if (!sandboxPre) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        // cluster-scoped admins cannot inspect or retire another user's private sandbox;
        // return 404 NOT_FOUND (identical to missing ID) to avoid an existence oracle.
        if (sandboxPre.ownerId !== ownerId && !adminCanAccessResource(caller.isAdmin, caller.adminScope, false)) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        // Only named shared sandboxes may be retired.
        if (sandboxPre.lifetime !== "shared") {
            throw invalidInput("Only named shared sandboxes can be retired; delete the owning session for dedicated sandboxes.");
        }

        if (input.dryRun === true) {
            if (sandboxPre.computeState === "deleting" && !sandboxPre.retiredAt) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DELETED",
                    retryable: false,
                    message: `Sandbox "${input.sandboxId}" is already being deleted and cannot be retired to preserve files.`,
                });
            }
            if (sandboxPre.version !== expectedVersion) {
                throw new ToolsSandboxError({
                    code: "VERSION_CONFLICT",
                    retryable: false,
                    message: `Expected sandbox version ${expectedVersion}, current version is ${sandboxPre.version}.`,
                });
            }
            const members = await this._store.listToolsSandboxMembers(sandboxPre.sandboxId);
            const active = members.filter((m) => m.membershipState === "active" || m.membershipState === "detaching");
            return {
                sandboxId: sandboxPre.sandboxId,
                name: sandboxPre.name,
                owner: formatSandboxPerson(sandboxPre.ownerDisplayName),
                state: sandboxPre.computeState,
                version: sandboxPre.version,
                affectedSessions: active.map((m) => ({
                    sessionId: m.sessionId,
                    membershipState: m.membershipState,
                })),
                filesPreserved: sandboxPre.computeState !== "deleted" || Boolean(sandboxPre.retiredAt),
                retired: false,
                retiredAt: sandboxPre.retiredAt,
            };
        }

        const { sandbox, affectedSessions } = await this._store.retireToolsSandbox({
            sandboxId: input.sandboxId,
            expectedVersion,
            reason: typeof input.reason === "string" ? input.reason.trim().slice(0, 500) : undefined,
        });
        return {
            sandboxId: sandbox.sandboxId,
            name: sandbox.name,
            owner: formatSandboxPerson(sandbox.ownerDisplayName),
            state: sandbox.computeState,
            version: sandbox.version,
            affectedSessions: affectedSessions.map((m) => ({
                sessionId: m.sessionId,
                membershipState: m.membershipState,
            })),
            filesPreserved: Boolean(sandbox.retiredAt),
            retired: Boolean(sandbox.retiredAt),
            retiredAt: sandbox.retiredAt,
        };
    }

    // ── Declarative Host Administration ─────────────────────────────────

    async listAdminContributions(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
    ): Promise<ListAdminContributionsResult> {
        if (!principal || !principal.isAdmin) {
            throw forbidden("Listing admin contributions requires administrator authority (fleet:admin).");
        }
        return { contributions: this._adminRegistry.listSerializable() };
    }

    async invokeAdminOperation(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        input: InvokeAdminOperationInput,
        signal?: AbortSignal,
    ): Promise<InvokeAdminOperationResult> {
        assertOnlyAllowedKeys(input, ALLOWED_INVOKE_ADMIN_KEYS, "invokeAdminOperation");
        const adminPrincipal: AdminContributionPrincipal | null = principal
            ? {
                provider: principal.provider,
                subject: principal.subject,
                isAdmin: Boolean(principal.isAdmin),
                adminScope: principal.adminScope,
                roles: principal.roles ?? [],
            }
            : null;
        const result = await this._adminRegistry.invoke(
            adminPrincipal,
            input.operation,
            input.input ?? {},
            signal,
        );
        return { result };
    }

    // ── Session Binding, Spawn Inheritance, Detach & Share Guards ───────

    async bindNewSession(
        principal: ToolsSandboxCallerPrincipal | null | undefined,
        opts: {
            sessionId: string;
            parentSessionId?: string | null;
            visibility?: string | null;
            workspace?: SessionWorkspace | { root: string; folder?: string } | null;
            toolsSandbox?: unknown;
        },
    ): Promise<SessionToolsSandboxView & { sessionId: string }> {
        const { ownerId, ownerInfo } = this._requirePrincipal(principal);

        let selection: ToolsSandboxSelection;
        let resolvedProfile: { providerId: string; profileId: string; profileRevision: string; profileSnapshot?: ToolsSandboxProfileSnapshot | null } | null = null;

        if (opts.parentSessionId) {
            if (opts.toolsSandbox !== undefined) {
                throw invalidInput("Child sessions inherit their parent's toolsSandbox and cannot specify an override.");
            }
            // Fail closed with SANDBOX_BINDING_MISSING when parent binding is absent.
            const parentBinding = await this._store.requireSessionSandboxBinding(opts.parentSessionId);
            if (parentBinding.membershipState !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: "Cannot spawn a child from a detached session.",
                });
            }
            if (parentBinding.kind === "null") {
                selection = { kind: "null" };
            } else {
                const parentSandbox = parentBinding.sandboxId
                    ? await this._store.getToolsSandbox(parentBinding.sandboxId)
                    : null;
                if (!parentSandbox) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: "Parent session sandbox binding is missing its sandbox record.",
                    });
                }
                if (parentBinding.kind === "dedicated") {
                    selection = { kind: "dedicated", profileId: parentSandbox.profileId };
                    resolvedProfile = {
                        providerId: parentSandbox.providerId,
                        profileId: parentSandbox.profileId,
                        profileRevision: parentSandbox.profileRevision,
                        ...(parentSandbox.profileSnapshot ? { profileSnapshot: parentSandbox.profileSnapshot } : {}),
                    };
                } else {
                    if (parentSandbox.ownerId !== ownerId) {
                        throw forbidden("Child session owner does not match the parent's named sandbox owner.");
                    }
                    selection = { kind: "shared", sandboxId: parentSandbox.sandboxId };
                }
            }
        } else {
            const explicit = opts.toolsSandbox !== undefined
                ? validateToolsSandboxSelection(opts.toolsSandbox)
                : undefined;
            selection = await this._store.resolveEffectiveToolsSandboxSelection({ ownerId, explicit });
            if (selection.kind === "dedicated") {
                const prof = await this._resolveTrustedProfile(selection.profileId);
                if (!prof.profile.modes.includes("dedicated")) {
                    throw new ToolsSandboxProviderError({
                        code: "PROFILE_UNAVAILABLE",
                        retryable: false,
                        message: `ToolsSandbox profile "${selection.profileId}" does not support dedicated mode.`,
                    });
                }
                const profileSnapshot = await this._captureProfileSnapshot(prof.providerId, prof.profile);
                resolvedProfile = {
                    providerId: prof.providerId,
                    profileId: prof.profile.profileId,
                    profileRevision: prof.profile.revision,
                    profileSnapshot,
                };
            }
        }

        if (selection.kind === "shared" && opts.visibility === "shared_write") {
            throw forbidden("Additional chat writers are not permitted on sessions bound to a named shared sandbox.");
        }

        let normalizedWorkspace: SessionWorkspace | null = null;
        if (opts.workspace !== undefined && opts.workspace !== null) {
            const checked = validateWorkspaceText(opts.workspace);
            if (!checked.ok) {
                throw invalidInput(`${checked.code}: ${checked.message}`);
            }
            if (selection.kind !== "null") {
                const managedExtra = validateManagedWorkspaceExtraNames(checked.workspace);
                if (!managedExtra.ok) {
                    throw invalidInput(`${managedExtra.code}: ${managedExtra.message}`);
                }
            }
            normalizedWorkspace = checked.workspace;
        }

        const { binding, sandbox } = await this._store.bindSessionSandbox({
            sessionId: opts.sessionId,
            owner: ownerInfo,
            selection,
            resolvedProfile,
            workspaceSpec: normalizedWorkspace,
        });
        const view = await this._buildSessionView(binding, sandbox);
        return { sessionId: opts.sessionId, ...view };
    }

    async getSessionToolsSandbox(sessionId: string): Promise<SessionToolsSandboxView> {
        const binding = await this._store.requireSessionSandboxBinding(sessionId);
        return this._buildSessionView(binding, null);
    }

    async assertSessionShareAllowed(
        sessionId: string,
        opts: { visibility?: string | null; grantAccess?: "read" | "write" | null },
    ): Promise<void> {
        const wantsWrite = opts.visibility === "shared_write" || opts.grantAccess === "write";
        if (!wantsWrite) return;
        // Fail closed on missing binding.
        const binding = await this._store.requireSessionSandboxBinding(sessionId);
        if (binding.kind === "shared") {
            throw forbidden("Additional chat writers are not permitted on sessions bound to a named shared sandbox.");
        }
    }

    async assertSessionNotDetached(
        sessionId: string,
    ): Promise<{ kind: "null" | "dedicated" | "shared"; lifetimeId: string } | null> {
        // Fail closed on missing binding for an existing session;
        // allow non-existent sessions to return their normal NOT_FOUND error;
        // defer soft-deleted managed sessions (revocationReason === "deleted") to deleted-session handling.
        const binding = await this._store.getSessionSandboxBinding(sessionId);
        if (!binding) {
            if (await this._store.hasSessionRow(sessionId)) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${sessionId}" is missing its durable sandbox binding.`,
                });
            }
            return null;
        }
        if (binding.kind !== "null"
            && (binding.membershipState === "detached"
                || (binding.membershipState === "revoked" && binding.revocationReason !== "deleted"))) {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: "This session was detached from its sandbox and cannot run commands or return to Worker.",
            });
        }
        return { kind: binding.kind, lifetimeId: binding.lifetimeId };
    }

    async recordSessionDeleted(sessionId: string): Promise<SessionToolsSandboxView | null> {
        const binding = await this._store.getSessionSandboxBinding(sessionId);
        const sandbox = binding?.sandboxId ? await this._store.getToolsSandbox(binding.sandboxId) : null;
        const existing = binding ? await this._buildSessionView(binding, sandbox) : null;
        await this._store.markSessionDeleted(sessionId);
        if (binding?.kind === "shared" && sandbox?.workspaceRef && typeof sandbox.ownerId === "string") {
            const sep = sandbox.ownerId.indexOf(":");
            if (sep > 0 && sep < sandbox.ownerId.length - 1) {
                await releaseDetachedMemberSandboxWorkspaceLeases(this._workspaceProvider, {
                    sessionId,
                    sandboxId: sandbox.sandboxId,
                    workspaceRef: sandbox.workspaceRef,
                    owner: { provider: sandbox.ownerId.slice(0, sep), subject: sandbox.ownerId.slice(sep + 1) },
                    providerId: sandbox.providerId,
                    profileId: sandbox.profileId,
                    profileRevision: sandbox.profileRevision,
                }).catch(() => {});
            }
        }
        return existing;
    }
}

Object.defineProperty(ToolsSandboxManagementService.prototype, Symbol.for("pilotswarm.toolsSandbox.managementService"), {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
});
