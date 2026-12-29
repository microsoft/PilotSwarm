/**
 * The folders of a session. A session has folders, never a path: everybody who opens a session asks foldersOfSession which
 * folders it has, and attaches them with attachSessionFolders. That is the turn, a parent that is opened again for a spawn,
 * and the tool session of a Workflow script.
 */
import type { SessionCatalog, SessionRow, SessionSandboxBindingRow, ToolsSandboxRow } from "./cms.js";
import type {
    ManagedSessionConfig, SessionWorkspace, SessionWorkspaceExtra, WorkspaceAttachRequest, WorkspaceDefaults, WorkspaceDefaultsContext,
    WorkspaceDefaultsRecord, WorkspaceProvider,
} from "./types.js";
import { DEFAULT_DESCRIBE_WORKSPACE_TIMEOUT_MS, raceWithTimeoutAndSignal } from "./null-tools-sandbox.js";
import { isToolsSandboxError, ToolsSandboxError, type ToolsSandboxFolder } from "./tools-sandbox.js";
import { describeWorkspaceForSandbox, normalizeWorkspaceSandboxOwner, refuseManagedHomeSubFolder, workspaceFolderRefs } from "./tools-sandbox-workspace.js";
import { isManagedHomeSubFolderRefusal, isRequiredWorkspaceExtra, workingFolderOf } from "./workspace-check.js";
import {
    applyWorkspaceDefaults, capturedWorkspaceDefaultsRecord, prepareWorkspace, prepareWorkspaceExtras, resolveWorkspaceDefaults, sandboxDefaultsRecord,
    workflowWorkspaceDefaults, workspaceDefaultsTarget,
} from "./workspace.js";
import type { WorkspaceWithDefaults } from "./workspace-defaults.js";

export interface SessionFoldersRequest {
    sessionId: string;
    row: Partial<Pick<SessionRow, "rootSessionId" | "owner" | "isSystem" | "toolsSandboxKind">> | null | undefined;
    /** The folders of the session's own record. */
    workspace?: SessionWorkspace | null;
    /** Its saved default folders. `undefined`: nobody saved them, so the deployment is asked. */
    saved: WorkspaceDefaultsRecord | null | undefined;
    provider: WorkspaceProvider | null | undefined;
    /** The sandbox of the session. Read only for a session that has one. */
    sandboxOf: () => Promise<{
        binding: Pick<SessionSandboxBindingRow, "workingDirectory"> | null;
        sandbox: Pick<ToolsSandboxRow, "sandboxId" | "workspaceRef" | "providerId" | "profileId" | "profileRevision" | "profileSnapshot"> | null;
    }>;
    describeTimeoutMs?: number;
    trace: (message: string) => void;
}

/** The sandbox of a session, as the catalog has it. */
export async function sandboxOfSession(catalog: SessionCatalog | null | undefined, sessionId: string): Promise<{ binding: SessionSandboxBindingRow | null; sandbox: ToolsSandboxRow | null }> {
    const binding = await catalog?.getSessionSandboxBinding?.(sessionId) ?? null;
    return { binding, sandbox: binding?.sandboxId ? await catalog?.getToolsSandbox?.(binding.sandboxId) ?? null : null };
}

export interface SessionFolders extends WorkspaceWithDefaults {
    /** The default folders behind `workspace`; null for a Shared sandbox, which has its own folders only. */
    defaults: WorkspaceDefaults | null;
    /** The working folder is the person's home only because the session's record names no folder. */
    homeIsDefault: boolean;
    /** A Shared sandbox: how its own folders are named and which of them are read-only. */
    /** The optional home is the only folder of a Shared sandbox, and it is away now: `workspace` is null. */
    homeAway?: { code: string; message: string };
    pinned: { workingFolderName: string; workingReadOnly: boolean; readOnlyExtras: ReadonlySet<string>; workspaceRef: string } | null;
}

/**
 * The folders of a session: those of its Shared sandbox, otherwise its record with the default folders. A folder that a
 * session with a sandbox cannot get is a WORKSPACE_* error, `retryable` when it is only not available now.
 */
export async function foldersOfSession(request: SessionFoldersRequest): Promise<SessionFolders> {
    if (request.row?.toolsSandboxKind === "shared") return await pinnedFolders(request);
    const defaults = await defaultFoldersOfSession(request);
    const applied = applyWorkspaceDefaults(request.workspace ?? null, defaults);
    for (const skip of applied.skipped) request.trace(`default folder "${skip.name}" left out for ${request.sessionId}: ${skip.reason}`);
    return { ...applied, defaults, homeIsDefault: !request.workspace && applied.homeIsWorkingFolder, pinned: null };
}

async function defaultFoldersOfSession({ sessionId, row, saved, provider, sandboxOf, trace }: SessionFoldersRequest): Promise<WorkspaceDefaults | null> {
    if (saved !== undefined) return workflowWorkspaceDefaults(saved);
    const context = { sessionId, rootSessionId: row?.rootSessionId ?? sessionId, owner: row?.owner ?? null, isSystem: Boolean(row?.isSystem) };
    if (row?.toolsSandboxKind !== "dedicated") {
        return await resolveWorkspaceDefaults(provider, context, { onError: (message) => trace(`workspace defaults for ${sessionId}: ${message}`) });
    }
    if (typeof provider?.defaultFolders !== "function") return null;
    const { sandbox } = await sandboxOf();
    return await askSandboxDefaultFolders(provider, { ...context, ...(sandbox ? { target: workspaceDefaultsTarget(sandbox) } : {}) });
}

/**
 * Asks the deployment for the default folders of a sandbox. A question that fails is an error here: a sandbox never starts
 * without folders that the person should have.
 */
export async function askSandboxDefaultFolders(provider: WorkspaceProvider, context: WorkspaceDefaultsContext): Promise<WorkspaceDefaults | null> {
    let failure: string | null = null;
    const defaults = await resolveWorkspaceDefaults(provider, context, { onError: (message) => { failure = message; } });
    if (failure) throw unavailable(`Default workspace folders could not be resolved for sandbox: ${failure}`, true);
    sandboxDefaultsRecord(defaults);
    return defaults;
}

function unavailable(message: string, retryable: boolean): ToolsSandboxError {
    return new ToolsSandboxError({ code: "WORKSPACE_UNAVAILABLE", retryable, message });
}

/** The folders of a Shared sandbox, as the sandbox itself has them. They never fall back to other folders of the Worker. */
async function pinnedFolders({ row, provider, sandboxOf, describeTimeoutMs }: SessionFoldersRequest): Promise<SessionFolders> {
    if (!provider?.describeForSandbox) throw unavailable("Shared sandbox requires a workspace provider with describeForSandbox and a session catalog.", false);
    const { binding, sandbox } = await sandboxOf().catch((error: any) => {
        throw unavailable(`Could not read Shared sandbox binding from catalog: ${error?.message ?? String(error)}`, true);
    });
    const owner = normalizeWorkspaceSandboxOwner(row?.owner);
    if (!binding || !sandbox?.workspaceRef || !owner) {
        throw unavailable("Shared sandbox binding, retained workspace reference, or authenticated owner is missing.", false);
    }
    const { workspaceRef } = sandbox;
    const timeoutMs = typeof describeTimeoutMs === "number" && Number.isFinite(describeTimeoutMs) && describeTimeoutMs > 0
        ? Math.max(20, Math.round(describeTimeoutMs)) : DEFAULT_DESCRIBE_WORKSPACE_TIMEOUT_MS;
    const described = await raceWithTimeoutAndSignal(
        (signal) => describeWorkspaceForSandbox(provider, {
            owner,
            target: {
                lifetime: "shared", sandboxId: sandbox.sandboxId, workspaceRef,
                ...(binding.workingDirectory ? { workingDirectory: binding.workingDirectory } : {}),
            },
            providerId: sandbox.providerId,
            profileId: sandbox.profileId,
            profileRevision: sandbox.profileRevision,
            signal,
        }),
        { timeoutMs, makeTimeoutError: () => unavailable(`Shared sandbox workspace describe failed: timed out after ${timeoutMs} ms.`, true) },
    ).catch((error: any) => {
        if (isToolsSandboxError(error) && error.code.startsWith("WORKSPACE_")) throw error;
        throw unavailable(`Shared sandbox workspace describe failed: ${error?.message ?? String(error)}`, !isToolsSandboxError(error) || error.retryable);
    });
    if (!described.ok) {
        throw Object.assign(new ToolsSandboxError({
            code: described.code, message: described.message, retryable: described.code === "WORKSPACE_UNAVAILABLE" && described.retryable !== false,
        }), typeof described.retryAfterMs === "number" ? { retryAfterMs: described.retryAfterMs } : {});
    }
    if (described.missingHome) {
        return {
            workspace: null, defaultNames: [], homeIsWorkingFolder: false, skipped: [], defaults: null, homeIsDefault: false, pinned: null, homeAway: described.missingHome,
        };
    }
    if (!described.workspace || !described.folderSpecs?.length) {
        throw unavailable("Shared sandbox workspace has no pinned folders; refusing to fall back to worker folders.", false);
    }
    const folderOf = new Map(described.workspace.folders.map((folder) => [folder.name, folder]));
    const startName = described.workspace.workingDirectory?.folder ?? "work";
    let working: { spec: (typeof described.folderSpecs)[number]; folder: ToolsSandboxFolder } | null = null;
    const extra: Record<string, SessionWorkspaceExtra> = {};
    const readOnlyExtras = new Set<string>();
    let homeExtra: string | undefined;
    for (const spec of described.folderSpecs) {
        const folder = folderOf.get(spec.name) ?? (spec.isWorking ? folderOf.get(startName) : undefined);
        // An optional folder that the sandbox does not have now: this Worker tries it too, and says why it is missing.
        if (!folder && (spec.isWorking || spec.required)) continue;
        if (folder && spec.isWorking && !working) {
            working = { spec, folder };
            continue;
        }
        extra[spec.name] = { root: spec.root, ...(spec.folder ? { folder: spec.folder } : {}), required: spec.required === true };
        if (folder?.readOnly) readOnlyExtras.add(spec.name);
        if (spec.home === true) homeExtra = spec.name;
    }
    if (!working) throw unavailable("Shared sandbox workspace has no resolvable working folder; refusing to fall back to worker folders.", false);
    return {
        workspace: {
            schema: 1,
            root: working.spec.root,
            ...(working.spec.folder ? { folder: working.spec.folder } : {}),
            ...(Object.keys(extra).length > 0 ? { extra } : {}),
        },
        defaultNames: [],
        ...(homeExtra ? { homeExtra } : {}),
        homeIsWorkingFolder: working.spec.home === true,
        skipped: [],
        defaults: null,
        homeIsDefault: false,
        pinned: { workingFolderName: working.folder.name, workingReadOnly: working.folder.readOnly === true, readOnlyExtras, workspaceRef },
    };
}

export interface AttachSessionFoldersOptions {
    provider: WorkspaceProvider | null | undefined;
    sessionId: string;
    row: SessionFoldersRequest["row"];
    revision: number;
    workerNodeId: string;
    turnIndex: number;
    affinityKey?: string;
    /** Every attach that was sent, also one that failed: the caller holds these folders, so that a release covers them. */
    onAttach: (request: WorkspaceAttachRequest) => void;
}

export type AttachedSessionFolders =
    | {
        ok: true;
        /** Undefined: the session runs without folders, because its optional home is missing. */
        attach?: NonNullable<ManagedSessionConfig["workspaceAttach"]>;
        missingHome?: { code: string; message: string };
        notices: string[];
    }
    /** `never`: a rule forbids this folder for the session. Otherwise it is only not available now. `extra`: which extra folder. */
    | { ok: false; code: string; message: string; retryAfterMs?: number; never: boolean; extra?: string };

/** Attaches the folders of a session on this Worker: the working folder, then the extra folders. */
export async function attachSessionFolders(folders: SessionFolders & { workspace: SessionWorkspace }, options: AttachSessionFoldersOptions): Promise<AttachedSessionFolders> {
    const { provider, sessionId, row, revision, workerNodeId, turnIndex, onAttach } = options;
    const { workspace, defaults, pinned } = folders;
    const rootSessionId = row?.rootSessionId ?? sessionId;
    const sandboxKind = row?.toolsSandboxKind === "dedicated" || row?.toolsSandboxKind === "shared" ? row.toolsSandboxKind : null;
    const owner = sandboxKind ? normalizeWorkspaceSandboxOwner(row?.owner) : null;
    const request = {
        sessionId, rootSessionId, workspace, revision, workerNodeId, turnIndex, purpose: "turn" as const,
        ...(sandboxKind ? { toolsSandboxKind: sandboxKind } : {}),
        ...(owner ? { owner } : {}),
    };
    // A sub-folder of the home is refused before anything is attached. An optional extra folder is left to its own attach.
    if (sandboxKind === "dedicated") {
        const refused = await refuseManagedHomeSubFolder(provider, { sessionId, rootSessionId, owner }, workspaceFolderRefs({
            ...workspace, extra: Object.fromEntries(Object.entries(workspace.extra ?? {}).filter(([, extra]) => isRequiredWorkspaceExtra(extra))),
        }));
        if (refused) return { ok: false, code: refused.code, message: refused.message, never: !refused.retryable, ...(refused.retryAfterMs !== undefined ? { retryAfterMs: refused.retryAfterMs } : {}) };
    }
    const failed = (failure: { code: string; message: string; retryAfterMs?: number }, extra?: string): AttachedSessionFolders => ({
        ok: false, code: failure.code, message: failure.message, never: sandboxKind !== null && isManagedHomeSubFolderRefusal(failure),
        ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
        ...(extra !== undefined ? { extra } : {}),
    });
    // The working folder alone: default extra folders do not count against the record's limit. Only a named checkout of a
    // Shared sandbox is asked for with its workspaceRef: the providers of the other roots do not know it.
    const working = await prepareWorkspace(provider, {
        ...request, workspace: workingFolderOf(workspace), ...(pinned && workspace.folder?.startsWith("sandboxes/") ? { workspaceRef: pinned.workspaceRef } : {}),
    }, { onAttach });
    if (!working.ok) {
        // Section 4.11: the person's own folder is the working folder only because the record has none. Unless it is
        // required, the session runs without folders: a plain chat must not wait for a file server.
        // A sandbox never runs without a required folder, so there the home holds the turn when another default folder is required.
        const optionalHome = folders.homeIsDefault && defaults?.home?.required !== true
            && !(sandboxKind && Object.values(workspace.extra ?? {}).some(isRequiredWorkspaceExtra));
        return optionalHome ? { ok: true, missingHome: { code: working.code, message: working.message }, notices: [] } : failed(working);
    }
    const extras = workspace.extra && Object.keys(workspace.extra).length > 0
        ? await prepareWorkspaceExtras(provider, request, { onAttach, ...(folders.homeExtra ? { adoptFrom: folders.homeExtra } : {}) })
        : [];
    const attached: NonNullable<NonNullable<ManagedSessionConfig["workspaceAttach"]>["extras"]> = [];
    const missing: NonNullable<NonNullable<ManagedSessionConfig["workspaceAttach"]>["extrasUnavailable"]> = [];
    const notices = working.notice ? [working.notice] : [];
    let home: NonNullable<ManagedSessionConfig["workspaceAttach"]>["home"];
    for (const extra of extras) {
        if (!extra.ok) {
            if (extra.required) return failed(extra, extra.name);
            missing.push({ name: extra.name, root: extra.root, ...(extra.folder ? { folder: extra.folder } : {}), code: extra.code, message: extra.message });
            continue;
        }
        if (extra.notice) notices.push(extra.notice);
        attached.push(pinned?.readOnlyExtras.has(extra.name) ? { ...extra.attach, readOnly: true } : extra.attach);
        if (extra.adopt && extra.name === folders.homeExtra) {
            home = { name: extra.name, path: extra.attach.path, adopt: extra.adopt, ...(extra.repo ? { repo: extra.repo } : {}), ...(extra.strictNoFollow ? { strictNoFollow: true } : {}) };
        }
    }
    const capturedDefaults = capturedWorkspaceDefaultsRecord(defaults);
    return {
        ok: true,
        notices,
        attach: {
            root: working.root.name, rootPath: working.root.path, path: working.path, realPath: working.realPath,
            ...(working.adopt ? { adopt: working.adopt } : {}),
            ...(working.repo ? { repo: working.repo } : {}),
            ...(home ? { home } : {}),
            ...(folders.homeIsWorkingFolder ? { homeIsWorkingFolder: true, homeRequired: defaults?.home?.required === true } : {}),
            ...(capturedDefaults ? { capturedDefaults } : {}),
            ...(folders.defaultNames.length > 0 ? { defaultExtras: [...folders.defaultNames] } : {}),
            ...(folders.homeExtra ? { defaultHomeExtra: folders.homeExtra } : {}),
            ...(working.strictNoFollow ? { strictNoFollow: true } : {}),
            ...(working.readOnly || pinned?.workingReadOnly ? { readOnly: true } : {}),
            ...(working.sandboxWritable ? { sandboxWritable: true } : {}),
            ...(pinned ? {
                managedSandboxPinned: true, workingFolderName: pinned.workingFolderName, ...(workspace.folder ? { workingFolder: workspace.folder } : {}),
            } : {}),
            revision, rootSessionId, turnIndex,
            ...(options.affinityKey ? { affinityKey: options.affinityKey } : {}),
            ...(attached.length > 0 ? { extras: attached } : {}),
            ...(missing.length > 0 ? { extrasUnavailable: missing } : {}),
        },
    };
}

/** An attach request as the folder that a Worker holds until its release. */
export function heldFolderOf(request: WorkspaceAttachRequest) {
    return {
        root: request.workspace.root,
        ...(request.workspace.folder ? { folder: request.workspace.folder } : {}),
        ...(request.attachment ? { attachment: request.attachment } : {}),
        rootSessionId: request.rootSessionId,
        revision: request.revision,
        turnIndex: request.turnIndex,
    };
}
