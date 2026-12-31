/**
 * Provider-neutral live workspace resolution, validation, revision hashing,
 * Describe/Retain/Release orchestration, uncontrolled Worker exclusion, and
 * checkout writer coordination for ToolsSandbox.
 *
 * PilotSwarm stays provider-neutral: folder references (`workspaceRef`,
 * `sourceRef`, `checkoutRef`) are opaque tokens. No host paths, credentials,
 * or infrastructure details appear in any type, error, or validation helper.
 */
import crypto from "node:crypto";
import { hasSandboxFolders, normalizeSandboxDefaultsRecord } from "./workspace-defaults.js";
import {
    ToolsSandboxError,
    assertSandboxedSessionHost,
    canonicalizeJsonRfc8785,
    isSandboxHomeFolder,
    isValidToolsSandboxIdentifier,
    isValidToolsSandboxOwnerSubject,
    sandboxHomeFolder,
    validateWorkspaceSandboxCapabilities,
    type ToolsSandboxDirectory,
    type ToolsSandboxFolder,
    type ToolsSandboxMemberRole,
    type ToolsSandboxSelection,
    type ToolsSandboxWorkspace,
    type WorkspaceSandboxDescribeRequest,
    type WorkspaceSandboxDescribeResult,
    type WorkspaceSandboxErrorCode,
    type WorkspaceSandboxOwner,
    type WorkspaceSandboxRefusal,
    type WorkspaceSandboxReleaseRequest,
    type WorkspaceSandboxReleaseResult,
    type WorkspaceSandboxRetainRequest,
    type WorkspaceSandboxRetainResult,
} from "./tools-sandbox.js";
import type { WorkspaceProvider } from "./types.js";
import { MANAGED_HOME_SUBFOLDER_MESSAGE, findHomeSubFolder, workspaceFolderRefs, type WorkspaceFolderRef } from "./workspace-check.js";
import {
    WORKSPACE_FILE_ERROR_CODES,
    checkWorkspaceFilePath,
    isReadOnlyPath,
    readOnlyMessage,
    runWorkspaceFileCall,
    workspaceFileError,
    type FolderChangeBy,
    type WorkspaceFileCall,
    type WorkspaceFilesConfig,
} from "./workspace-files.js";
import { workspaceGit, type GitRun } from "./workspace-git.js";

// ─── Owner Identity & Opaque Reference Checks ────────────────────────────────

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function invalidWorkspaceInput(message: string): ToolsSandboxError {
    return new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message });
}

/** The refusal of a change in a read-only folder. It names the part that can be changed, if there is one. */
function readOnlyFolder(folder: ToolsSandboxFolder, what = "Folder", by: FolderChangeBy = "sandbox"): string {
    if (by === "person") return `${what} "${folder.name}": ${readOnlyMessage(folder, by)}.`;
    return `${what} "${folder.name}" is read-only${folder.writableSubfolder ? `; only files in its folder "${folder.writableSubfolder}" can be changed` : ""}.`;
}

function workspaceRefusal(
    code: WorkspaceSandboxErrorCode,
    message: string,
    retryable = false,
    retryAfterMs?: number,
): WorkspaceSandboxRefusal {
    return {
        ok: false,
        code,
        message,
        retryable,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
}

/**
 * Normalize an authenticated workspace/sandbox owner while preserving every
 * identity field the session path carries (provider, subject, email,
 * displayName) so session, sandbox, portal, and repository-service paths
 * always compute the exact same owner and home folder name.
 */
export function normalizeWorkspaceSandboxOwner(
    owner: WorkspaceSandboxOwner | null | undefined,
): WorkspaceSandboxOwner | null {
    if (!owner || typeof owner !== "object") return null;
    const provider = typeof owner.provider === "string" ? owner.provider : "";
    const subject = typeof owner.subject === "string" ? owner.subject : "";
    if (!provider || provider !== provider.trim() || !subject || subject !== subject.trim()) return null;
    const email = typeof owner.email === "string" && owner.email.trim() ? owner.email.trim() : undefined;
    const displayName = typeof owner.displayName === "string" && owner.displayName.trim() ? owner.displayName.trim() : undefined;
    return {
        provider,
        subject,
        ...(email ? { email } : {}),
        ...(displayName ? { displayName } : {}),
    };
}

/**
 * Single canonical home-folder name for a person.
 * Used identically by session defaults, home-provider, sandbox describe/retain,
 * portal, and repo-service so email-bearing owners never diverge between paths.
 */
export function workspacePersonFolderName(
    owner: Pick<WorkspaceSandboxOwner, "provider" | "subject" | "email"> | null | undefined,
    isSystem = false,
): string {
    if (isSystem || !owner || owner.provider === "system") return "_system";
    if (owner.provider === "anonymous") return "_anon";
    const email = typeof owner.email === "string" ? owner.email.trim().toLowerCase() : "";
    const raw = email || `${owner.provider}-${owner.subject}`.toLowerCase();
    let name = raw.replace(/[^a-z0-9._-]/g, "_").replace(/_+/g, "_").slice(0, 128);
    if (!name || name.startsWith("_") || name.startsWith(".")) name = `u${name}`;
    return name;
}

/**
 * Compare two authenticated sandbox owners by stable provider + subject only
 * (never display name or email).
 */
export function sameWorkspaceSandboxOwner(
    a: WorkspaceSandboxOwner | null | undefined,
    b: WorkspaceSandboxOwner | null | undefined,
): boolean {
    if (!a || !b) return false;
    return isValidToolsSandboxIdentifier(a.provider)
        && !a.provider.includes(":")
        && isValidToolsSandboxOwnerSubject(a.subject)
        && a.provider === b.provider
        && a.subject === b.subject;
}

/**
 * Verify that an owner is an authenticated non-system principal.
 * System sessions cannot own or join a user's managed sandbox.
 */
export function assertAuthorizedWorkspaceSandboxOwner(
    owner: WorkspaceSandboxOwner | null | undefined,
): WorkspaceSandboxRefusal | null {
    if (!owner
        || !isValidToolsSandboxIdentifier(owner.provider)
        || owner.provider.includes(":")
        || !isValidToolsSandboxOwnerSubject(owner.subject)) {
        return workspaceRefusal("WORKSPACE_FORBIDDEN", "An authenticated sandbox owner (provider and subject) is required.");
    }
    if (owner.provider === "system") {
        return workspaceRefusal("WORKSPACE_FORBIDDEN", "System sessions cannot own or join a user's managed sandbox.");
    }
    return null;
}

/**
 * Check that a workspace, folder, or checkout reference is an opaque token:
 * non-empty trimmed identifier matching `^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`
 * with no host path, URL/credentials, or traversal.
 */
export function isOpaqueWorkspaceRef(value: unknown): value is string {
    return isValidToolsSandboxIdentifier(value) && !value.includes("..");
}

/**
 * Gate use of `WorkspaceAttachRequest.workspaceRef` on a WorkspaceProvider that
 * implements the shared sandbox capabilities. Stock providers silently ignore
 * `workspaceRef`, so core refuses with a typed WORKSPACE_UNSUPPORTED error
 * before ever calling `ensureAttached`.
 */
export function assertProviderSupportsWorkspaceRef(
    provider: WorkspaceProvider | null | undefined,
    workspaceRef: unknown,
): void {
    if (!isOpaqueWorkspaceRef(workspaceRef)) {
        throw invalidWorkspaceInput("WorkspaceAttachRequest.workspaceRef must be an opaque reference.");
    }
    validateWorkspaceSandboxCapabilities(provider, "shared");
}

function isCleanRelativeSubpath(value: unknown): value is string {
    if (typeof value !== "string") return false;
    if (value.length > 4096 || CONTROL_CHAR_RE.test(value)) return false;
    if (value === "") return true;
    if (value.startsWith("/") || value.startsWith("\\") || WINDOWS_DRIVE_RE.test(value)) return false;
    const parts = value.split("/");
    return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

// ─── Workspace Descriptor Validation & Revision ──────────────────────────────

export function validateToolsSandboxFolder(folder: unknown): ToolsSandboxFolder {
    if (!folder || typeof folder !== "object" || Array.isArray(folder)) {
        throw invalidWorkspaceInput("ToolsSandboxFolder must be an object.");
    }
    const f = folder as Record<string, unknown>;
    if (!isValidToolsSandboxIdentifier(f.name)) {
        throw invalidWorkspaceInput("ToolsSandboxFolder.name must be a non-empty trimmed string.");
    }
    if (!isOpaqueWorkspaceRef(f.sourceRef)) {
        throw invalidWorkspaceInput(`ToolsSandboxFolder "${f.name}" sourceRef must be an opaque reference, not a host path or URL.`);
    }
    if (f.checkoutRef !== null && !isOpaqueWorkspaceRef(f.checkoutRef)) {
        throw invalidWorkspaceInput(`ToolsSandboxFolder "${f.name}" checkoutRef must be null or an opaque reference.`);
    }
    if (typeof f.readOnly !== "boolean") {
        throw invalidWorkspaceInput(`ToolsSandboxFolder "${f.name}" readOnly must be a boolean.`);
    }
    if (typeof f.required !== "boolean") {
        throw invalidWorkspaceInput(`ToolsSandboxFolder "${f.name}" required must be a boolean.`);
    }
    // Any other folder can hold files that a session on the Worker follows.
    if (f.writableSubfolder !== undefined && (f.readOnly !== true || f.checkoutRef !== null || !isSandboxHomeFolder(f.writableSubfolder))) {
        throw invalidWorkspaceInput(`ToolsSandboxFolder "${f.name}" writableSubfolder must be the folder of the sandbox provider, such as "${sandboxHomeFolder("aks")}", in a read-only folder without a checkout.`);
    }
    return {
        name: f.name,
        sourceRef: f.sourceRef,
        checkoutRef: f.checkoutRef,
        readOnly: f.readOnly,
        ...(f.writableSubfolder !== undefined ? { writableSubfolder: f.writableSubfolder as string } : {}),
        required: f.required,
    };
}

/** A sandbox never gets the folder of another provider. */
function assertFolderOfProvider(workspace: ToolsSandboxWorkspace, providerId: string): void {
    for (const folder of workspace.folders) {
        if (folder.writableSubfolder !== undefined && folder.writableSubfolder !== sandboxHomeFolder(providerId)) {
            throw invalidWorkspaceInput(`ToolsSandboxFolder "${folder.name}" writableSubfolder "${folder.writableSubfolder}" is not the folder of sandbox provider "${providerId}".`);
        }
    }
}

export function validateToolsSandboxDirectory(
    dir: unknown,
    allowedFolderNames: ReadonlySet<string>,
): ToolsSandboxDirectory {
    if (!dir || typeof dir !== "object" || Array.isArray(dir)) {
        throw invalidWorkspaceInput("ToolsSandboxDirectory must be an object.");
    }
    const d = dir as Record<string, unknown>;
    if (!isValidToolsSandboxIdentifier(d.folder) || !allowedFolderNames.has(d.folder)) {
        throw invalidWorkspaceInput(`workingDirectory.folder "${String(d.folder)}" is not an authorized folder.`);
    }
    if (!isCleanRelativeSubpath(d.relativePath)) {
        throw invalidWorkspaceInput(`workingDirectory.relativePath "${String(d.relativePath)}" must be a clean relative path inside the folder.`);
    }
    return { folder: d.folder, relativePath: d.relativePath };
}

const MAX_TRANSIENT_ENTRY_PATTERNS = 16;
const MAX_TRANSIENT_PATTERN_LENGTH = 64;
const MAX_TRANSIENT_WILDCARD_STARS = 4;

/**
 * Iterative O(N*M) linear-time filename glob matcher (`*` and `?`) with zero
 * regex backtracking.
 */
function matchGlobLinear(text: string, pattern: string): boolean {
    let ti = 0;
    let pi = 0;
    let starIdx = -1;
    let matchIdx = 0;
    while (ti < text.length) {
        if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
            ti += 1;
            pi += 1;
        } else if (pi < pattern.length && pattern[pi] === "*") {
            starIdx = pi;
            matchIdx = ti;
            pi += 1;
        } else if (starIdx !== -1) {
            pi = starIdx + 1;
            matchIdx += 1;
            ti = matchIdx;
        } else {
            return false;
        }
    }
    while (pi < pattern.length && pattern[pi] === "*") pi += 1;
    return pi === pattern.length;
}

/**
 * Validate a provider-declared `transientEntryPatterns` list: short list of
 * simple filename glob patterns (no path separators, traversal, control chars,
 * wildcard-only match-everything patterns, or excessive `*` runs).
 */
export function validateTransientEntryPatterns(patterns: unknown): readonly string[] | undefined {
    if (patterns === undefined || patterns === null) return undefined;
    if (!Array.isArray(patterns)) {
        throw invalidWorkspaceInput("ToolsSandboxWorkspace.transientEntryPatterns must be a string array.");
    }
    if (patterns.length > MAX_TRANSIENT_ENTRY_PATTERNS) {
        throw invalidWorkspaceInput(`ToolsSandboxWorkspace.transientEntryPatterns accepts at most ${MAX_TRANSIENT_ENTRY_PATTERNS} patterns.`);
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of patterns) {
        if (
            typeof raw !== "string"
            || raw.length === 0
            || raw.length > MAX_TRANSIENT_PATTERN_LENGTH
            || CONTROL_CHAR_RE.test(raw)
            || raw.includes("/")
            || raw.includes("\\")
            || raw.includes("..")
        ) {
            throw invalidWorkspaceInput(`Invalid transientEntryPattern "${String(raw)}".`);
        }
        const collapsed = raw.replace(/\*+/g, "*");
        if (!/[^*?]/.test(collapsed)) {
            throw invalidWorkspaceInput(`transientEntryPattern "${raw}" must contain at least one literal character and cannot match everything.`);
        }
        const starCount = (collapsed.match(/\*/g) ?? []).length;
        if (starCount > MAX_TRANSIENT_WILDCARD_STARS) {
            throw invalidWorkspaceInput(`transientEntryPattern "${raw}" exceeds maximum wildcard count (${MAX_TRANSIENT_WILDCARD_STARS}).`);
        }
        if (!seen.has(collapsed)) {
            seen.add(collapsed);
            out.push(collapsed);
        }
    }
    return out.length > 0 ? out : undefined;
}

/**
 * Match a filename or relative path's basename against provider-declared
 * transient filename glob patterns (`*` and `?`) in linear time.
 * Returns false immediately when no patterns are declared.
 */
export function matchesTransientEntryPattern(
    nameOrPath: string,
    patterns: readonly string[] | null | undefined,
): boolean {
    if (!patterns || patterns.length === 0 || !nameOrPath) return false;
    const slash = nameOrPath.lastIndexOf("/");
    const base = slash >= 0 ? nameOrPath.slice(slash + 1) : nameOrPath;
    if (!base) return false;
    for (const pattern of patterns) {
        if (!pattern) continue;
        if (matchGlobLinear(base, pattern)) return true;
    }
    return false;
}

/**
 * Validate a non-null ToolsSandboxWorkspace descriptor.
 * - Rejects empty folder lists (an empty workspace must be represented as `null` / omitted).
 * - Rejects duplicate folder names and non-opaque references.
 * - Rejects any layout where a folder with `checkoutRef: null` shares a `sourceRef`
 *   with a folder carrying a non-null `checkoutRef` (hiding a writable checkout).
 */
export function validateToolsSandboxWorkspace(workspace: unknown): ToolsSandboxWorkspace {
    if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) {
        throw invalidWorkspaceInput("ToolsSandboxWorkspace must be an object.");
    }
    const ws = workspace as Record<string, unknown>;
    if (!isOpaqueWorkspaceRef(ws.workspaceRef)) {
        throw invalidWorkspaceInput("ToolsSandboxWorkspace.workspaceRef must be an opaque reference.");
    }
    if (!isValidToolsSandboxIdentifier(ws.revision)) {
        throw invalidWorkspaceInput("ToolsSandboxWorkspace.revision must be a non-empty trimmed string.");
    }
    if (!Array.isArray(ws.folders) || ws.folders.length === 0) {
        throw invalidWorkspaceInput("ToolsSandboxWorkspace.folders must be non-empty; omit or return null when there are no folders.");
    }

    const seenNames = new Set<string>();
    const checkoutBySource = new Map<string, string | null>();
    const folders: ToolsSandboxFolder[] = [];

    for (const raw of ws.folders) {
        const folder = validateToolsSandboxFolder(raw);
        if (seenNames.has(folder.name)) {
            throw invalidWorkspaceInput(`Duplicate folder name "${folder.name}" in ToolsSandboxWorkspace.`);
        }
        seenNames.add(folder.name);
        if (checkoutBySource.has(folder.sourceRef)) {
            const existing = checkoutBySource.get(folder.sourceRef);
            if (existing !== folder.checkoutRef) {
                throw invalidWorkspaceInput(
                    `Folder "${folder.name}" shares sourceRef "${folder.sourceRef}" with conflicting checkoutRef.`,
                );
            }
        } else {
            checkoutBySource.set(folder.sourceRef, folder.checkoutRef);
        }
        folders.push(folder);
    }

    let workingDirectory: ToolsSandboxDirectory | null = null;
    if (ws.workingDirectory !== null && ws.workingDirectory !== undefined) {
        workingDirectory = validateToolsSandboxDirectory(ws.workingDirectory, seenNames);
        const start = folders.find((folder) => folder.name === workingDirectory!.folder)?.writableSubfolder;
        if (start && workingDirectory.relativePath === "") workingDirectory = { folder: workingDirectory.folder, relativePath: start };
    }
    const transientEntryPatterns = validateTransientEntryPatterns(ws.transientEntryPatterns);
    const heldBy = ws.heldBy as ToolsSandboxWorkspace["heldBy"];
    if (heldBy !== undefined && !(Array.isArray(heldBy) && heldBy.every((one) => isOpaqueWorkspaceRef(one?.workspaceRef) && (one.root === undefined || typeof one.root === "string")))) {
        throw invalidWorkspaceInput("ToolsSandboxWorkspace.heldBy must be a list of { workspaceRef, root }.");
    }

    return {
        workspaceRef: ws.workspaceRef,
        revision: ws.revision,
        folders,
        workingDirectory,
        ...(transientEntryPatterns ? { transientEntryPatterns } : {}),
        ...(heldBy ? { heldBy: heldBy.map(({ workspaceRef, root }) => ({ workspaceRef, ...(root ? { root } : {}) })) } : {}),
    };
}

/** What a sandbox provider gets: the folders, and nothing about who holds them. */
export function foldersForSandboxProvider(workspace: ToolsSandboxWorkspace): ToolsSandboxWorkspace {
    const { heldBy: _heldBy, ...rest } = workspace;
    return rest;
}

const digestOf = (value: unknown): string => crypto.createHash("sha256").update(canonicalizeJsonRfc8785(value), "utf8").digest("hex");

const revisionFolder = (f: ToolsSandboxFolder) => ({
    name: f.name,
    sourceRef: f.sourceRef,
    checkoutRef: f.checkoutRef,
    readOnly: f.readOnly,
    ...(f.writableSubfolder !== undefined ? { writableSubfolder: f.writableSubfolder } : {}),
    required: f.required,
});

/**
 * Compute a deterministic workspace revision covering backing identities, access
 * modes, required flags, and opaque dependency identities — explicitly excluding
 * file contents and member workingDirectory.
 *
 * `start` is only for a Dedicated sandbox: the folder below a clone where it starts. A program in the sandbox keeps the start
 * folder of its first call, so another one needs a restart, as each other change of the folders. The top of a clone has none.
 *
 * It has two parts. The first covers what must be there: the required folders, the dependencies, and which optional
 * folders were `asked` for. Then comes one mark for each optional folder that is there now. So two revisions show
 * whether folders differ only because an optional one is here or away (onlyOptionalFoldersDiffer).
 */
export function computeToolsSandboxWorkspaceRevision(input: {
    folders: readonly ToolsSandboxFolder[];
    dependencies?: readonly string[];
    asked?: ReadonlyArray<{ name: string; root: string; folder?: string }>;
    start?: string;
}): string {
    const folders = input.folders
        .map((f) => validateToolsSandboxFolder(f))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const dependencies = [...new Set((input.dependencies ?? []).map((dep) => {
        if (!isOpaqueWorkspaceRef(dep)) {
            throw invalidWorkspaceInput(`Workspace dependency "${String(dep)}" must be an opaque reference.`);
        }
        return dep;
    }))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const asked = (input.asked ?? [])
        .map(({ name, root, folder }) => ({ name, root, folder: folder ?? "" }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const required = digestOf({
        folders: folders.filter((f) => f.required).map(revisionFolder), dependencies, ...(asked.length > 0 ? { asked } : {}), ...(input.start ? { start: input.start } : {}),
    });
    return `wsrev:${required}${folders.filter((f) => !f.required).map((f) => `.${digestOf(revisionFolder(f)).slice(0, 12)}`).sort().join("")}`;
}

/** The two parts of a revision, or null when a provider made it in its own way. */
function readFoldersRevision(revision: string | null | undefined): { required: string; optional: string[] } | null {
    if (!/^wsrev:[0-9a-f]{64}(\.[0-9a-f]{12})*$/.test(revision ?? "")) return null;
    const [required, ...optional] = revision!.split(".");
    return { required, optional };
}

/**
 * Whether the folders of a pod (`pod`, the revision of its start) and the folders of now differ only because an optional
 * folder is here or away. Such a pod goes on working. `back`: now there is one that the pod does not have. `gone`: the pod
 * has one that is away now.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxFolderChange.tla OnlyOptional
export function onlyOptionalFoldersDiffer(pod: string | null | undefined, now: string | null | undefined): { back: boolean; gone: boolean } | null {
    const a = readFoldersRevision(pod);
    const b = readFoldersRevision(now);
    if (!a || !b || pod === now || a.required !== b.required) return null;
    return { back: b.optional.some((mark) => !a.optional.includes(mark)), gone: a.optional.some((mark) => !b.optional.includes(mark)) };
}

/**
 * The folders that a pod has: the list that its start wrote down (`pod`, null when no pod runs), whatever is here or away now.
 * Everybody uses this list: the prompt, get_session_workspace, the portal, the provider, and the locks for writers.
 */
export function foldersOfPod(workspace: ToolsSandboxWorkspace, pod: ToolsSandboxWorkspace | null | undefined): ToolsSandboxWorkspace {
    if (!pod || !onlyOptionalFoldersDiffer(pod.revision, workspace.revision)) return workspace;
    const start = workspace.workingDirectory;
    return {
        ...workspace,
        revision: pod.revision,
        folders: pod.folders,
        workingDirectory: start && !pod.folders.some((folder) => folder.name === start.folder) ? pod.workingDirectory : start,
        ...(pod.transientEntryPatterns ? { transientEntryPatterns: pod.transientEntryPatterns } : {}),
    };
}

/** A pod that started without any folder, because the optional home was away. It has no folder before its next start. */
export function startedWithoutFolders(sandbox: { computeState: string; workspaceRevision: string | null }): boolean {
    return sandbox.workspaceRevision === "" && (sandbox.computeState === "starting" || sandbox.computeState === "running");
}

/**
 * Verify that two resolved workspaces describe the identical authorized folder
 * set and revision for joining a shared named sandbox. Different member
 * `workingDirectory` subdirectories within the same folder set are permitted.
 */
export function workspacesMatchForSharedSandbox(
    expected: ToolsSandboxWorkspace | null,
    actual: ToolsSandboxWorkspace | null,
): { ok: true } | WorkspaceSandboxRefusal {
    if (expected === null && actual === null) return { ok: true };
    if (expected === null || actual === null) {
        return workspaceRefusal("WORKSPACE_MISMATCH", "Shared sandbox workspace presence does not match.");
    }
    if (expected.workspaceRef !== actual.workspaceRef) {
        return workspaceRefusal("WORKSPACE_MISMATCH", "Shared sandbox workspaceRef does not match.");
    }
    if (expected.revision !== actual.revision) {
        return workspaceRefusal("WORKSPACE_MISMATCH", "Shared sandbox workspace revision does not match.");
    }
    if (expected.folders.length !== actual.folders.length) {
        return workspaceRefusal("WORKSPACE_MISMATCH", "Shared sandbox folder set count does not match.");
    }
    const sortByName = (list: readonly ToolsSandboxFolder[]) =>
        [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const a = sortByName(expected.folders);
    const b = sortByName(actual.folders);
    for (let i = 0; i < a.length; i += 1) {
        if (
            a[i].name !== b[i].name
            || a[i].sourceRef !== b[i].sourceRef
            || a[i].checkoutRef !== b[i].checkoutRef
            || a[i].readOnly !== b[i].readOnly
            || a[i].writableSubfolder !== b[i].writableSubfolder
            || a[i].required !== b[i].required
        ) {
            return workspaceRefusal("WORKSPACE_MISMATCH", `Shared sandbox folder "${a[i].name}" does not match.`);
        }
    }
    return { ok: true };
}

// ─── Home Sub-Folders in Sandboxed Sessions ──────────────────────────────────

export { MANAGED_HOME_SUBFOLDER_MESSAGE, findHomeSubFolder, workspaceFolderRefs, type WorkspaceFolderRef } from "./workspace-check.js";

const HOME_DEFAULTS_TIMEOUT_MS = 5_000;

/** The owner's home folder, or why it could not be read. A provider without `defaultFolders`, or one that names no home, has none. */
export type ManagedHomeLookup =
    | { ok: true; home: { root: string; folder?: string } | null }
    | { ok: false; refusal: WorkspaceSandboxRefusal };

/**
 * Read the owner's home folder from the provider's `defaultFolders`, within a
 * deadline. A throw or a timeout is a failed lookup, never "no home": the
 * refusal is retryable WORKSPACE_UNAVAILABLE and carries `policyUnverified`.
 */
export async function lookupManagedHomeFolder(
    provider: Pick<WorkspaceProvider, "defaultFolders"> | null | undefined,
    ctx: { sessionId: string; rootSessionId?: string; owner?: { provider: string; subject: string; email?: string | null; displayName?: string | null } | null },
): Promise<ManagedHomeLookup> {
    if (typeof provider?.defaultFolders !== "function") return { ok: true, home: null };
    const owner = normalizeWorkspaceSandboxOwner(ctx.owner as WorkspaceSandboxOwner | null | undefined);
    const ownerErr = assertAuthorizedWorkspaceSandboxOwner(owner);
    if (ownerErr) return { ok: false, refusal: ownerErr };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const defaults = await Promise.race([
            Promise.resolve().then(() => provider.defaultFolders!({
                sessionId: ctx.sessionId,
                rootSessionId: ctx.rootSessionId ?? ctx.sessionId,
                owner,
                isSystem: false,
            })),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`no answer within ${HOME_DEFAULTS_TIMEOUT_MS} ms`)), HOME_DEFAULTS_TIMEOUT_MS);
            }),
        ]);
        const home = defaults && typeof defaults === "object" ? defaults.home : undefined;
        return { ok: true, home: home && typeof home.root === "string" && home.root ? home : null };
    } catch (error: any) {
        return {
            ok: false,
            refusal: {
                ...workspaceRefusal("WORKSPACE_UNAVAILABLE", `Your home folder could not be checked (${error?.message ?? error}); retry shortly.`, true),
                policyUnverified: true,
            },
        };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Sandboxed (Dedicated and Shared) sessions do not take a sub-folder of the
 * person's home folder: the person can rename it from their own pods, so a
 * later step that uses it by name can land in another folder. The home is
 * the provider's default home folder for the owner (section 4.11). Call it
 * before any provider call that touches the folders. It fails closed when
 * the home cannot be read.
 */
export async function refuseManagedHomeSubFolder(
    provider: Pick<WorkspaceProvider, "defaultFolders"> | null | undefined,
    ctx: { sessionId: string; rootSessionId?: string; owner?: { provider: string; subject: string; email?: string | null; displayName?: string | null } | null },
    folders: readonly WorkspaceFolderRef[],
): Promise<WorkspaceSandboxRefusal | null> {
    if (folders.length === 0 || typeof provider?.defaultFolders !== "function") return null;
    const lookup = await lookupManagedHomeFolder(provider, ctx);
    if (!lookup.ok) return lookup.refusal;
    return findHomeSubFolder(folders, lookup.home) ? workspaceRefusal("WORKSPACE_FORBIDDEN", MANAGED_HOME_SUBFOLDER_MESSAGE) : null;
}

/**
 * Why a sandbox can never get folders, or null. Only the given keys are checked; an invalid owner has its own
 * refusal (assertAuthorizedWorkspaceSandboxOwner, canonicalToolsSandboxOwnerId). Without this refusal a session
 * would run without its folders, and the files that it writes would be lost with the sandbox.
 */
export function refuseUnusableSandboxFolders(
    ctx: { provider?: Pick<WorkspaceProvider, "describeForSandbox"> | null; owner?: WorkspaceSandboxOwner | null },
): WorkspaceSandboxRefusal | null {
    if ("provider" in ctx && typeof ctx.provider?.describeForSandbox !== "function") {
        return workspaceRefusal("WORKSPACE_UNSUPPORTED", "The folders of this deployment cannot be used in a tool sandbox. "
            + "Create the session on the Worker, or ask an administrator for a folder provider with sandbox support.");
    }
    if ("owner" in ctx && (!ctx.owner || ctx.owner.provider === "system")) {
        return workspaceRefusal("WORKSPACE_FORBIDDEN", "A session without an owner cannot use folders in a tool sandbox. "
            + "Sign in and create the session again, or create it on the Worker.");
    }
    return null;
}

/**
 * The name that a pod's row keeps for its folders. The empty text is a pod without folders, so that new folders restart it.
 * No provider can give an empty revision. NULL is an older row: nobody knows its folders.
 */
export function sandboxFoldersRevision(workspace: ToolsSandboxWorkspace | null): string {
    return workspace?.revision ?? "";
}

// ─── Describe / Retain / Release Core Orchestration ──────────────────────────

/**
 * Retain an independent named-sandbox workspace hold via WorkspaceProvider.
 * Throws ToolsSandboxError(WORKSPACE_UNSUPPORTED) when the provider does not
 * implement retainForSandbox + describeForSandbox + releaseSandbox.
 */
export async function retainWorkspaceForSandbox(
    provider: WorkspaceProvider | null | undefined,
    req: WorkspaceSandboxRetainRequest,
): Promise<WorkspaceSandboxRetainResult> {
    validateWorkspaceSandboxCapabilities(provider, "shared");
    const ownerErr = assertAuthorizedWorkspaceSandboxOwner(req.owner);
    if (ownerErr) return ownerErr;
    if (!isValidToolsSandboxIdentifier(req.sandboxId)) {
        throw invalidWorkspaceInput("WorkspaceSandboxRetainRequest.sandboxId must be a non-empty trimmed string.");
    }
    if (req.reservationKey !== undefined && !isValidToolsSandboxIdentifier(req.reservationKey)) {
        throw invalidWorkspaceInput("WorkspaceSandboxRetainRequest.reservationKey must be a valid opaque identifier.");
    }
    const homeRefusal = await refuseManagedHomeSubFolder(provider, { sessionId: req.sandboxId, owner: req.owner },
        [...workspaceFolderRefs(req.workspace, req.defaults), ...(req.folderSpecs ?? [])]);
    if (homeRefusal) return homeRefusal;

    const normalizedReq: WorkspaceSandboxRetainRequest = req.defaults
        ? { ...req, defaults: normalizeSandboxDefaultsRecord(req.workspace, req.defaults) }
        : req;
    const result = await provider!.retainForSandbox!(normalizedReq);
    if (!result.ok) return result;
    if (!isOpaqueWorkspaceRef(result.workspaceRef)) {
        throw invalidWorkspaceInput("WorkspaceProvider.retainForSandbox returned a non-opaque workspaceRef.");
    }
    if (result.workspace === null) {
        return { ok: true, workspaceRef: result.workspaceRef, workspace: null, ...(result.root ? { root: result.root } : {}) };
    }
    const validated = validateToolsSandboxWorkspace(result.workspace);
    assertFolderOfProvider(validated, req.providerId);
    if (validated.workspaceRef !== result.workspaceRef) {
        throw invalidWorkspaceInput("Retained workspace.workspaceRef does not match result.workspaceRef.");
    }
    return {
        ok: true,
        workspaceRef: result.workspaceRef,
        workspace: validated,
        ...(result.folderSpecs !== undefined ? { folderSpecs: result.folderSpecs } : {}),
        ...(result.root ? { root: result.root } : {}),
    };
}

/**
 * Resolve authorized live folders for a managed ToolsSandbox acquisition.
 * Omits the workspace (`workspace: null`) only when the resolved selection and
 * defaults contain no folders. Throws WORKSPACE_UNSUPPORTED when live folders
 * are requested from a provider without `describeForSandbox`.
 */
export async function describeWorkspaceForSandbox(
    provider: WorkspaceProvider | null | undefined,
    req: WorkspaceSandboxDescribeRequest,
    opts: { forRelease?: boolean } = {},
): Promise<WorkspaceSandboxDescribeResult> {
    const ownerErr = assertAuthorizedWorkspaceSandboxOwner(req.owner);
    if (ownerErr) return ownerErr;

    const normalizedReq: WorkspaceSandboxDescribeRequest = req.target.lifetime === "dedicated" && req.target.defaults
        ? { ...req, target: { ...req.target, defaults: normalizeSandboxDefaultsRecord(req.target.workspace, req.target.defaults) } }
        : opts.forRelease ? { ...req, purpose: "release" } : req;
    if (req.target.lifetime === "dedicated" && !hasSandboxFolders(req.target.workspace, req.target.defaults)) {
        if (!provider?.describeForSandbox) {
            return { ok: true, workspace: null };
        }
        const emptyRes = await provider.describeForSandbox(normalizedReq);
        if (!emptyRes.ok) return emptyRes;
        if (emptyRes.workspace !== null) {
            throw invalidWorkspaceInput("Dedicated target with zero folders must describe workspace: null.");
        }
        return { ok: true, workspace: null };
    }

    validateWorkspaceSandboxCapabilities(
        provider,
        req.target.lifetime === "shared" ? "shared" : "dedicated-folders",
    );
    if (req.target.lifetime === "dedicated") {
        const homeRefusal = await refuseManagedHomeSubFolder(provider,
            { sessionId: req.target.sessionId, rootSessionId: req.target.rootSessionId, owner: req.owner },
            workspaceFolderRefs(req.target.workspace, req.target.defaults));
        if (homeRefusal) return homeRefusal;
    }

    const result = await provider!.describeForSandbox!(normalizedReq);
    if (!result.ok) return result;
    // A Shared sandbox's retained folders come back from the provider. A
    // composed provider checks them before it describes any of them; this
    // covers any other provider. Lease release is exempt.
    if (req.target.lifetime === "shared" && !opts.forRelease && Array.isArray(result.folderSpecs)) {
        const homeRefusal = await refuseManagedHomeSubFolder(provider,
            { sessionId: req.target.sessionId ?? req.target.sandboxId, owner: req.owner }, result.folderSpecs);
        if (homeRefusal) return homeRefusal;
    }
    if (result.workspace === null) {
        return { ok: true, workspace: null, ...(result.missingHome ? { missingHome: result.missingHome, missing: result.missing ?? [] } : {}) };
    }
    const validated = validateToolsSandboxWorkspace(result.workspace);
    // A release only gives back.
    if (!opts.forRelease) assertFolderOfProvider(validated, req.providerId);
    if (req.target.lifetime === "dedicated" && !validated.heldBy && typeof provider!.releaseSandbox === "function") {
        const root = req.target.workspace?.root ?? req.target.defaults?.workingFolder?.root;
        validated.heldBy = [{ workspaceRef: validated.workspaceRef, ...(root ? { root } : {}) }];
    }
    if (req.target.lifetime === "shared" && validated.workspaceRef !== req.target.workspaceRef) {
        return workspaceRefusal("WORKSPACE_MISMATCH", "Described shared workspaceRef does not match the retained reference.");
    }
    return {
        ok: true,
        workspace: validated,
        ...(result.folderSpecs !== undefined ? { folderSpecs: result.folderSpecs } : {}),
        ...(result.missing?.length ? { missing: result.missing } : {}),
    };
}

/**
 * Release an independent named-sandbox workspace hold ONLY after compute
 * resource removal has been confirmed (or when the sandbox never allocated
 * compute). Never drops the hold while compute removal is unconfirmed.
 */
export async function releaseWorkspaceForSandbox(
    provider: WorkspaceProvider | null | undefined,
    req: WorkspaceSandboxReleaseRequest,
    opts: { computeReleaseConfirmed: boolean },
): Promise<WorkspaceSandboxReleaseResult> {
    validateWorkspaceSandboxCapabilities(provider, "shared");
    const ownerErr = assertAuthorizedWorkspaceSandboxOwner(req.owner);
    if (ownerErr) return ownerErr;
    if (!isValidToolsSandboxIdentifier(req.sandboxId)) {
        throw invalidWorkspaceInput("WorkspaceSandboxReleaseRequest requires a valid sandboxId.");
    }
    if (req.reservationKey !== undefined && !isValidToolsSandboxIdentifier(req.reservationKey)) {
        throw invalidWorkspaceInput("WorkspaceSandboxReleaseRequest.reservationKey must be a valid opaque identifier.");
    }
    const isReconcileWithoutRef = req.reconcile === true && (req.workspaceRef === undefined || req.workspaceRef === null || req.workspaceRef === "");
    if (!isReconcileWithoutRef && !isOpaqueWorkspaceRef(req.workspaceRef)) {
        throw invalidWorkspaceInput("WorkspaceSandboxReleaseRequest requires an opaque workspaceRef (or reconcile: true for interrupted reservations).");
    }
    if (opts.computeReleaseConfirmed !== true) {
        return workspaceRefusal(
            "WORKSPACE_BUSY",
            `Named sandbox "${req.sandboxId}" workspace hold cannot be released before compute removal is confirmed.`,
            true,
        );
    }
    return provider!.releaseSandbox!(req);
}

// ─── Uncontrolled Worker Exclusion ───────────────────────────────────────────

/**
 * Exclude uncontrolled Worker (`kind: "null"`) sessions from managed checkouts.
 * A Worker shell runs directly without sandbox fencing; never pretend a
 * writer reservation constrains an unrestricted local shell.
 */
export function assertManagedCheckoutAccess(input: {
    bindingKind: ToolsSandboxSelection["kind"];
    checkoutRef: string | null;
}): void {
    if (input.bindingKind === "null" && input.checkoutRef !== null) {
        throw new ToolsSandboxError({
            code: "WORKSPACE_FORBIDDEN",
            retryable: false,
            message: `Uncontrolled Worker ("null") sessions cannot attach or write managed checkout "${input.checkoutRef}".`,
        });
    }
}

// ─── Checkout Writer Coordination Seam ────────────

export type CheckoutWriterLeaseState = "active" | "job_running";

export interface CheckoutWriterHolder {
    sandboxId: string | null;
    sessionId: string;
    lifetimeId: string;
    role: ToolsSandboxMemberRole;
    holderId?: string;
    callId: string;
    allocationId?: string | null;
    startId?: string | null;
    leaseEpoch?: number;
}

export type CheckoutWriterHolderKey = Pick<
    CheckoutWriterHolder,
    "sandboxId" | "sessionId" | "lifetimeId" | "role" | "callId"
> & {
    holderId?: string;
    allocationId?: string | null;
    startId?: string | null;
};

/**
 * Flat durable lease row shape matching CMS `checkout_writer_leases` and its
 * `CheckoutWriterLeaseRow` 1-to-1.
 */
export interface CheckoutWriterLeaseRecord {
    checkoutRef: string;
    sandboxId: string | null;
    sessionId: string;
    lifetimeId: string;
    role: ToolsSandboxMemberRole;
    holderId: string;
    callId: string;
    allocationId: string | null;
    startId: string | null;
    leaseEpoch: number;
    leaseState: CheckoutWriterLeaseState;
    acquiredAt: Date | string;
    updatedAt: Date | string;
}

export interface ReserveCheckoutWritersRequest {
    /** Deduplicated, lexically sorted (code-unit / SQL COLLATE "C") checkoutRefs. */
    checkoutRefs: readonly string[];
    holder: CheckoutWriterHolder;
}

export type ReserveCheckoutWritersResult =
    | { ok: true; leases: readonly CheckoutWriterLeaseRecord[] }
    | {
        ok: false;
        code: "WORKSPACE_BUSY";
        retryable?: true;
        message?: string;
        conflicts: readonly CheckoutWriterLeaseRecord[];
    };

export interface TransitionCheckoutWritersRequest {
    checkoutRefs?: readonly string[];
    holder: CheckoutWriterHolderKey;
    leaseState: CheckoutWriterLeaseState;
}

export type ReleaseCheckoutWritersProof =
    | "call_exited"
    | "job_tree_exited"
    | "member_detached"
    | "resource_released"
    | "portal_write_finished";

export interface ReleaseCheckoutWritersRequest {
    checkoutRefs?: readonly string[];
    holder: CheckoutWriterHolderKey;
    proof: ReleaseCheckoutWritersProof;
}

/**
 * Narrow persistence seam between workspace writer planning and guarded
 * execution, and the CMS `checkout_writer_leases` table.
 *
 * Ordering rule: `checkoutRefs` are always sorted by UTF-16 code units
 * (matching PostgreSQL `COLLATE "C"`).
 */
export interface CheckoutWriterLeaseStore {
    reserve(req: ReserveCheckoutWritersRequest): Promise<ReserveCheckoutWritersResult>;
    transition(req: TransitionCheckoutWritersRequest): Promise<{ updated: number }>;
    release(req: ReleaseCheckoutWritersRequest): Promise<{ released: number }>;
    list(checkoutRefs?: readonly string[]): Promise<readonly CheckoutWriterLeaseRecord[]>;
}

export function sameLeaseHolder(record: CheckoutWriterLeaseRecord, key: CheckoutWriterHolderKey): boolean {
    if (
        (record.sandboxId ?? null) !== (key.sandboxId ?? null)
        || record.sessionId !== key.sessionId
        || record.lifetimeId !== key.lifetimeId
        || record.role !== key.role
        || record.callId !== key.callId
    ) {
        return false;
    }
    if (key.holderId !== undefined && record.holderId !== key.holderId) {
        return false;
    }
    if (key.allocationId !== undefined && key.allocationId !== null && record.allocationId !== key.allocationId) {
        return false;
    }
    if (key.startId !== undefined && key.startId !== null && record.startId !== key.startId) {
        return false;
    }
    return true;
}

export function sortLexicalUnique(refs: readonly string[]): string[] {
    return [...new Set(refs)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ─── Writer Reservation Planning & Guarded Execution ─────────────────────────

export type CheckoutWriterOperation =
    | { kind: "shell" | "background_job" | "managed_write_tool" }
    | { kind: "managed_read_tool" | "portal_file_read" | "canvas_file_read"; folder?: string }
    | { kind: "workspace_git"; folder: string; mutates?: boolean; unrestricted?: boolean }
    | { kind: "canvas_command"; folder: string; canReachAllWritable?: boolean }
    /**
     * `path` and `toPath` are relative to their folders. They matter in a read-only folder with a writable subfolder.
     * `byPerson`: the person changes a file in the Workspace tab, and may change all of such a folder. Never set it for an
     * agent or a canvas app.
     */
    | { kind: "portal_file_write" | "canvas_file_write"; folder: string; path?: string; byPerson?: true }
    | { kind: "portal_file_move" | "canvas_file_move"; folder: string; toFolder?: string; path?: string; toPath?: string; byPerson?: true };

export type CheckoutWriterPlan =
    | { ok: true; needsWriter: boolean; checkoutRefs: string[] }
    | WorkspaceSandboxRefusal;

function writableCheckoutsOf(workspace: ToolsSandboxWorkspace): string[] {
    const refs: string[] = [];
    for (const folder of workspace.folders) {
        if (!folder.readOnly && folder.checkoutRef !== null) {
            refs.push(folder.checkoutRef);
        }
    }
    return sortLexicalUnique(refs);
}

function findFolder(workspace: ToolsSandboxWorkspace, name: string): ToolsSandboxFolder | null {
    return workspace.folders.find((f) => f.name === name) ?? null;
}

/**
 * Decide which canonical `checkoutRef`s an operation must reserve, in stable
 * lexical order, checking folder presence and readOnly grants before reserving.
 *
 * - Unrestricted shell, background jobs, and managed write tools reserve ALL
 *   writable checkouts in the workspace (deduplicating aliases).
 * - Pure read-only operations take ZERO writer reservations.
 * - Git commands reserve the target folder's checkout (or all writable
 *   checkouts when `unrestricted` is true).
 * - Canvas commands reserve reachable writable checkouts (all writable by
 *   default so a sandboxed command cannot race another mounted checkout, or
 *   the target folder when `canReachAllWritable: false`).
 * - Portal and canvas file writes reserve the target folder's checkout; moves
 *   reserve both source and destination checkouts in lexical order.
 */
const READ_ONLY_WORKSPACE_GIT_WHAT = new Set<string>(["status", "log", "show", "file", "compare"]);
const WRITE_WORKSPACE_GIT_WHAT = new Set<string>(["checkout", "restore"]);

/**
 * Canonical workspace-level Git read/write classification (agrees 1-to-1 with
 * `classifyWorkspaceGitExecution` on `what`). Pure read-only queries
 * (`status`, `log`, `show`, `file`, `compare`) return `"read"` and take NO
 * checkout writer reservation; mutating (`checkout`, `restore`) and unknown
 * values fail closed to `"write"`.
 */
export function classifyWorkspaceGitOperation(what: unknown): "read" | "write" {
    if (typeof what === "string" && READ_ONLY_WORKSPACE_GIT_WHAT.has(what)) return "read";
    if (typeof what === "string" && WRITE_WORKSPACE_GIT_WHAT.has(what)) return "write";
    return "write";
}

export function resolveCheckoutWriterPlan(
    workspace: ToolsSandboxWorkspace | null | undefined,
    operation: CheckoutWriterOperation,
): CheckoutWriterPlan {
    if (
        operation.kind === "managed_read_tool"
        || operation.kind === "portal_file_read"
        || operation.kind === "canvas_file_read"
    ) {
        if (operation.folder !== undefined) {
            if (!workspace || !findFolder(workspace, operation.folder)) {
                return workspaceRefusal("WORKSPACE_NOT_FOUND", `Folder "${operation.folder}" is not in the authorized workspace.`);
            }
        }
        return { ok: true, needsWriter: false, checkoutRefs: [] };
    }

    if (!workspace) {
        return { ok: true, needsWriter: false, checkoutRefs: [] };
    }

    if (
        operation.kind === "shell"
        || operation.kind === "background_job"
        || operation.kind === "managed_write_tool"
    ) {
        const checkoutRefs = writableCheckoutsOf(workspace);
        return { ok: true, needsWriter: checkoutRefs.length > 0, checkoutRefs };
    }

    if (operation.kind === "workspace_git") {
        const folder = findFolder(workspace, operation.folder);
        if (!folder) {
            return workspaceRefusal("WORKSPACE_NOT_FOUND", `Folder "${operation.folder}" is not in the authorized workspace.`);
        }
        // Pure read-only Git queries take NO checkout writer reservation.
        if (operation.mutates === false) {
            return { ok: true, needsWriter: false, checkoutRefs: [] };
        }
        // In a folder with a writable subfolder the mount decides: this plan does not know the repository's path.
        if (operation.mutates && folder.readOnly && !folder.writableSubfolder) {
            return workspaceRefusal("WORKSPACE_FORBIDDEN", `Folder "${folder.name}" is read-only.`);
        }
        // Default unrestricted=true for mutating/agent Git because hooks/filters
        // can reach other checkouts; hook-disabled portal Git may pass unrestricted: false.
        const checkoutRefs = operation.unrestricted === false
            ? (!folder.readOnly && folder.checkoutRef !== null ? [folder.checkoutRef] : [])
            : writableCheckoutsOf(workspace);
        return { ok: true, needsWriter: checkoutRefs.length > 0, checkoutRefs };
    }

    if (operation.kind === "canvas_command") {
        const folder = findFolder(workspace, operation.folder);
        if (!folder) {
            return workspaceRefusal("WORKSPACE_NOT_FOUND", `Folder "${operation.folder}" is not in the authorized workspace.`);
        }
        const checkoutRefs = operation.canReachAllWritable === false
            ? (!folder.readOnly && folder.checkoutRef !== null ? [folder.checkoutRef] : [])
            : writableCheckoutsOf(workspace);
        return { ok: true, needsWriter: checkoutRefs.length > 0, checkoutRefs };
    }

    if (operation.kind === "portal_file_write" || operation.kind === "canvas_file_write") {
        const folder = findFolder(workspace, operation.folder);
        if (!folder) {
            return workspaceRefusal("WORKSPACE_NOT_FOUND", `Folder "${operation.folder}" is not in the authorized workspace.`);
        }
        const by = operation.byPerson === true ? "person" : "sandbox";
        if (isReadOnlyPath(folder, operation.path ?? "", "entry", by)) {
            return workspaceRefusal("WORKSPACE_FORBIDDEN", readOnlyFolder(folder, "Folder", by));
        }
        const checkoutRefs = folder.checkoutRef !== null ? [folder.checkoutRef] : [];
        return { ok: true, needsWriter: checkoutRefs.length > 0, checkoutRefs };
    }

    if (operation.kind === "portal_file_move" || operation.kind === "canvas_file_move") {
        const from = findFolder(workspace, operation.folder);
        if (!from) {
            return workspaceRefusal("WORKSPACE_NOT_FOUND", `Folder "${operation.folder}" is not in the authorized workspace.`);
        }
        const by = operation.byPerson === true ? "person" : "sandbox";
        if (isReadOnlyPath(from, operation.path ?? "", "entry", by)) {
            return workspaceRefusal("WORKSPACE_FORBIDDEN", readOnlyFolder(from, "Folder", by));
        }
        const toName = operation.toFolder ?? operation.folder;
        const to = findFolder(workspace, toName);
        if (!to) {
            return workspaceRefusal("WORKSPACE_NOT_FOUND", `Destination folder "${toName}" is not in the authorized workspace.`);
        }
        if (isReadOnlyPath(to, operation.toPath ?? "", "entry", by)) {
            return workspaceRefusal("WORKSPACE_FORBIDDEN", readOnlyFolder(to, "Destination folder", by));
        }
        const refs: string[] = [];
        if (from.checkoutRef !== null) refs.push(from.checkoutRef);
        if (to.checkoutRef !== null) refs.push(to.checkoutRef);
        const checkoutRefs = sortLexicalUnique(refs);
        return { ok: true, needsWriter: checkoutRefs.length > 0, checkoutRefs };
    }

    return workspaceRefusal("WORKSPACE_UNSUPPORTED", `Unsupported checkout writer operation.`);
}

/**
 * Deterministic local file-call error codes that prove the local child process
 * exited without mutating target bytes (pre-write validation or ETag conflict).
 * Never includes TIMEOUT or IO errors.
 */
const DETERMINISTIC_LOCAL_PREWRITE_ERROR_CODES = new Set<string>([
    WORKSPACE_FILE_ERROR_CODES.CONFLICT,
    WORKSPACE_FILE_ERROR_CODES.EXISTS,
    WORKSPACE_FILE_ERROR_CODES.NOT_FOUND,
    WORKSPACE_FILE_ERROR_CODES.READ_ONLY,
    WORKSPACE_FILE_ERROR_CODES.OUTSIDE,
    WORKSPACE_FILE_ERROR_CODES.PATH_INVALID,
    WORKSPACE_FILE_ERROR_CODES.TOO_LARGE,
    WORKSPACE_FILE_ERROR_CODES.NOT_A_FILE,
    WORKSPACE_FILE_ERROR_CODES.NOT_A_FOLDER,
    WORKSPACE_FILE_ERROR_CODES.NOT_EMPTY,
    WORKSPACE_FILE_ERROR_CODES.FOLDER_UNKNOWN,
    WORKSPACE_FILE_ERROR_CODES.NOT_OPENED,
    WORKSPACE_FILE_ERROR_CODES.DISABLED,
    WORKSPACE_FILE_ERROR_CODES.ROOT_UNAVAILABLE,
    "CANVAS_WS_DENIED",
    "CANVAS_WS_PARAM_INVALID",
]);

export function hasPositiveNoMutationProof(error: unknown, localFileOp: boolean): boolean {
    if (!error || typeof error !== "object") return false;
    const e = error as Record<string, unknown>;
    if (e.confirmedNotStarted === true) return true;
    if (e.commitFenceRejected === true) return true;
    if (e.details && typeof e.details === "object" && (e.details as Record<string, unknown>).commitFenceRejected === true) {
        return true;
    }
    if (localFileOp && typeof e.code === "string" && DETERMINISTIC_LOCAL_PREWRITE_ERROR_CODES.has(e.code)) {
        return true;
    }
    return false;
}

/**
 * The look right before a write outside every pod changes its folder. It asks for its own lock and makes it young in one statement,
 * so nobody can take the lock between the look and the change. No answer means no change, and a late one too: the
 * lock can be over again.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla LookAtLock
export async function assertOwnLock(renew: () => Promise<{ readonly updated: number }>, checkoutRefs: readonly string[]): Promise<void> {
    const asked = performance.now();
    const why = await renew().then(({ updated }) => updated === checkoutRefs.length && performance.now() - asked <= 10_000 ? null : "the save took too long. Try again",
        (error) => `the database did not answer (${error?.message ?? error})`);
    if (why === null) return;
    throw Object.assign(new ToolsSandboxError({
        code: "WORKSPACE_BUSY",
        retryable: true,
        message: `The file was not written: ${why}.`,
        details: { commitFenceRejected: true },
    }), { commitFenceRejected: true });
}

/**
 * While a write outside every pod runs, its lock is asked for again every 10 seconds, so a renewal that fails costs nothing: a lock is
 * good for 45 seconds. Without its process, the lock ends by its age. The answer ends the renewal.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla LockAges
export function keepLockYoung(renew: () => Promise<unknown>): () => void {
    const timer = setInterval(() => void renew().catch(() => {}), 10_000);
    timer.unref?.();
    return () => clearInterval(timer);
}

/**
 * Execute an operation under its planned checkout writer reservations (fail-closed).
 * - Pure reads run immediately without acquiring any reservation.
 * - Mints a unique per-execution holderId token so concurrent re-entry with the
 *   same logical holder key is refused with WORKSPACE_BUSY and one execution
 *   can never free another execution's lease.
 * - Releases ONLY on positive proof:
 *   1) `jobTreeState === "exited"` on managed calls,
 *   2) completed local portal/canvas file operation (`localFileOp: true`),
 *   3) confirmed `notStarted` or deterministic local pre-write refusal.
 * - Every other outcome keeps the lease: the write may still run. It ends when the write ends, or by itself when it is older
 *   than a write can take (cms.ts, outsideWriterLives).
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla ReserveLock
export async function withCheckoutWriterReservation<T>(input: {
    store: CheckoutWriterLeaseStore;
    workspace: ToolsSandboxWorkspace | null | undefined;
    operation: CheckoutWriterOperation;
    holder: CheckoutWriterHolder;
    releaseProof?: ReleaseCheckoutWritersProof;
    /** True ONLY for synchronous local portal/canvas file calls whose return proves child process exit. */
    localFileOp?: boolean;
    run: (ctx: {
        holder: CheckoutWriterHolder;
        checkoutRefs: readonly string[];
        /**
         * Commit fence — asks for this writer's own lease row(s) by exact
         * `holderId` immediately before rename, and makes them young again. Throws `WORKSPACE_BUSY` with
         * `commitFenceRejected: true` if gone or no longer held by this writer.
         */
        assertLeaseStillHeld: () => Promise<void>;
    }) => Promise<T>;
}): Promise<T> {
    const plan = resolveCheckoutWriterPlan(input.workspace, input.operation);
    if (!plan.ok) {
        throw new ToolsSandboxError({
            code: plan.code,
            retryable: plan.retryable,
            message: plan.message,
        });
    }
    if (!plan.needsWriter) {
        return input.run({
            holder: input.holder,
            checkoutRefs: [],
            assertLeaseStillHeld: async () => {},
        });
    }

    // Mint a unique per-execution holderId token (prevents same-holder re-entry).
    const baseHolderId = input.holder.holderId ?? `${input.holder.role}:${input.holder.sessionId}`;
    const execHolder: CheckoutWriterHolder = {
        ...input.holder,
        holderId: `${baseHolderId}:${crypto.randomUUID()}`,
    };

    const reserved = await input.store.reserve({ checkoutRefs: plan.checkoutRefs, holder: execHolder });
    if (!reserved.ok) {
        const conflicts = Array.isArray(reserved.conflicts) ? reserved.conflicts : [];
        const busyRefs = conflicts.length > 0
            ? conflicts.map((c) => `"${c.checkoutRef}"`).join(", ")
            : plan.checkoutRefs.map((r) => `"${r}"`).join(", ");
        const message = typeof reserved.message === "string" && reserved.message.trim().length > 0
            ? reserved.message
            : `Checkout ${busyRefs} is in use: another command or save can still write to it.`;
        throw new ToolsSandboxError({
            code: "WORKSPACE_BUSY",
            retryable: true,
            message,
            details: {
                conflicts: conflicts.map((c) => ({
                    checkoutRef: c.checkoutRef,
                    leaseState: c.leaseState,
                    sessionId: c.sessionId,
                    role: c.role,
                    callId: c.callId,
                })),
            },
        });
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla LookAtLock
    const renewLease = () => input.store.transition({ checkoutRefs: plan.checkoutRefs, holder: execHolder, leaseState: "active" });
    const assertLeaseStillHeld = () => assertOwnLock(renewLease, plan.checkoutRefs);

    const releaseLease = () => input.store.release({
        checkoutRefs: plan.checkoutRefs,
        holder: execHolder,
        proof: input.releaseProof ?? (input.localFileOp ? "portal_write_finished" : "call_exited"),
    });
    const stopRenewal = input.localFileOp === true ? keepLockYoung(renewLease) : () => {};
    // Isolate input.run() from all store calls so a store failure can NEVER trigger release.
    let result!: T;
    let runThrew = false;
    let runError: unknown;
    try {
        result = await input.run({
            holder: execHolder,
            checkoutRefs: plan.checkoutRefs,
            assertLeaseStillHeld,
        });
    } catch (error) {
        runThrew = true;
        runError = error;
    }

    if (runThrew) {
        // A child process that does not end when it is killed can still write. Its lock is renewed until its end.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla EndSave, TimeLimit
        const { writerEndedConfirmed, waitForChildExit } = (runError && typeof runError === "object" ? runError : {}) as { writerEndedConfirmed?: unknown; waitForChildExit?: unknown };
        const ended = input.localFileOp === true && (writerEndedConfirmed === true || (writerEndedConfirmed !== false && !waitForChildExit));
        if (input.localFileOp === true && waitForChildExit && !ended) {
            void Promise.resolve(waitForChildExit).finally(stopRenewal).then(releaseLease).catch(() => {});
            throw runError;
        }
        stopRenewal();
        if (ended || hasPositiveNoMutationProof(runError, input.localFileOp === true)) await releaseLease().catch(() => {});
        throw runError;
    }
    stopRenewal();

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla EndSave
    if (input.localFileOp === true) {
        await releaseLease();
        return result!;
    }

    const jobTreeState = result && typeof result === "object"
        ? (result as Record<string, unknown>).jobTreeState
        : undefined;

    if (jobTreeState === "exited") {
        await releaseLease();
        return result!;
    }

    if (jobTreeState === "running") {
        // Do NOT catch and release: if transition fails (e.g. 40001), lease stays active and error surfaces.
        await input.store.transition({
            checkoutRefs: plan.checkoutRefs,
            holder: execHolder,
            leaseState: "job_running",
        });
        return result!;
    }

    // No proof of its end, so the lock stays.
    return result!;
}

// ─── Coordinated Writer Entry Points ────────────────────────────────────

function assertValidLeaseStore(store: CheckoutWriterLeaseStore | null | undefined): asserts store is CheckoutWriterLeaseStore {
    if (
        !store
        || typeof store.reserve !== "function"
        || typeof store.transition !== "function"
        || typeof store.release !== "function"
        || typeof store.list !== "function"
    ) {
        throw invalidWorkspaceInput("A CheckoutWriterLeaseStore is required for managed workspace writer operations.");
    }
}

function assertBindingAccessForPlan(
    bindingKind: ToolsSandboxSelection["kind"] | undefined,
    workspace: ToolsSandboxWorkspace,
    operation: CheckoutWriterOperation,
): void {
    if (!bindingKind) return;
    const plan = resolveCheckoutWriterPlan(workspace, operation);
    if (!plan.ok) return;
    for (const ref of plan.checkoutRefs) {
        assertManagedCheckoutAccess({ bindingKind, checkoutRef: ref });
    }
}

const READ_ONLY_PORTAL_OPS = new Set(["list", "stat", "read", "zip", "find"]);

function normalizePosixClean(p: string): string {
    return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

function pathsOverlapPosix(a: string, b: string): boolean {
    const na = normalizePosixClean(a);
    const nb = normalizePosixClean(b);
    return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * Bind folder path lookup directly to a `ToolsSandboxWorkspace` descriptor:
 * - Returns `null` for any folder name absent from `workspace.folders`.
 * - Resolves by each folder's opaque `sourceRef` through `resolveSourceRef`.
 * - Refuses (`WORKSPACE_FORBIDDEN`) if a folder with `checkoutRef: null` resolves
 *   to a path that overlaps any managed checkout (`checkoutRef !== null`) in the
 *   same descriptor, closing any mismatch between the reservation plan and disk I/O.
 */
export function createDescriptorFolderResolver(
    workspace: ToolsSandboxWorkspace,
    resolveSourceRef: (sourceRef: string) => { base: string; rootPath: string } | null,
): (folderName: string) => { base: string; rootPath: string } | null {
    const folderByName = new Map<string, ToolsSandboxFolder>();
    const managedCheckoutBases: string[] = [];
    for (const folder of workspace.folders) {
        folderByName.set(folder.name, folder);
        if (folder.checkoutRef !== null) {
            const loc = resolveSourceRef(folder.sourceRef);
            if (loc?.base) managedCheckoutBases.push(loc.base);
        }
    }
    return (folderName: string) => {
        const folder = folderByName.get(folderName);
        if (!folder) return null;
        const loc = resolveSourceRef(folder.sourceRef);
        if (!loc) return null;
        if (folder.checkoutRef === null) {
            for (const managedBase of managedCheckoutBases) {
                if (pathsOverlapPosix(loc.base, managedBase)) {
                    throw new ToolsSandboxError({
                        code: "WORKSPACE_FORBIDDEN",
                        retryable: false,
                        message: `Folder "${folder.name}" (checkoutRef: null) cannot overlap a managed checkout backing path.`,
                    });
                }
            }
        }
        return loc;
    };
}

/**
 * Run a portal workspace file call against a managed sandbox workspace:
 * - Pure reads (`list`, `stat`, `read`, `zip`, `find`) take no writer reservation.
 * - Writes (`write`, `mkdir`, `delete`) and `move` reserve the affected
 *   checkout(s) in lexical order, run the file operation (including ETag
 *   `ifMatch` comparison under the held reservation), and release afterwards.
 * - Competing writers receive `WORKSPACE_BUSY` before any file byte is touched;
 *   stale tags receive `WORKSPACE_FILES_CONFLICT` with the live `etag`.
 */
export async function runCoordinatedPortalFileCall(input: {
    store: CheckoutWriterLeaseStore;
    workspace: ToolsSandboxWorkspace;
    holder: CheckoutWriterHolder;
    filesConfig: WorkspaceFilesConfig;
    resolveFolder: (folderName: string) => { base: string; rootPath: string } | null;
    call: WorkspaceFileCall;
    bindingKind?: ToolsSandboxSelection["kind"];
    noLinks?: boolean;
    /** The person changes the file in the Workspace tab (CheckoutWriterOperation). */
    byPerson?: true;
    /** Runs right before the change. If it fails, nothing is changed. */
    beforeChange?: () => Promise<void>;
}): Promise<Record<string, any>> {
    assertSandboxedSessionHost();
    assertValidLeaseStore(input.store);
    const { call, filesConfig } = input;
    const op = call.op;
    const byPerson = input.byPerson === true ? { byPerson: true as const } : {};
    const operation: CheckoutWriterOperation = READ_ONLY_PORTAL_OPS.has(op)
        ? { kind: "portal_file_read", folder: call.folder }
        : op === "move"
            ? { kind: "portal_file_move", folder: call.folder, toFolder: call.toFolder ?? call.folder, path: call.path, toPath: call.toPath, ...byPerson }
            : { kind: "portal_file_write", folder: call.folder, path: call.path, ...byPerson };

    assertBindingAccessForPlan(input.bindingKind, input.workspace, operation);

    const from = input.resolveFolder(call.folder);
    if (!from) {
        throw workspaceFileError(WORKSPACE_FILE_ERROR_CODES.FOLDER_UNKNOWN, `Unknown workspace folder "${call.folder}".`);
    }

    const transientPatterns = validateTransientEntryPatterns(input.workspace.transientEntryPatterns);
    const request: Record<string, unknown> = {
        op,
        base: from.base,
        rootPath: from.rootPath,
        path: checkWorkspaceFilePath(call.path),
        ...(input.noLinks ? { noLinks: true } : {}),
        ...(transientPatterns ? { transientEntryPatterns: [...transientPatterns] } : {}),
    };

    if (op === "write") {
        request.contentBase64 = call.contentBase64;
        if (call.ifMatch === null || typeof call.ifMatch === "string") request.ifMatch = call.ifMatch;
        request.createParents = call.createParents === true;
    } else if (op === "zip" && call.paths !== undefined) {
        request.paths = call.paths.map((p) => checkWorkspaceFilePath(p));
    } else if (op === "find") {
        request.query = call.query;
    } else if (op === "delete") {
        request.recursive = call.recursive === true;
    } else if (op === "move") {
        const toFolderName = call.toFolder ?? call.folder;
        const to = input.resolveFolder(toFolderName);
        if (!to) {
            throw workspaceFileError(WORKSPACE_FILE_ERROR_CODES.FOLDER_UNKNOWN, `Unknown destination folder "${toFolderName}".`);
        }
        request.toBase = to.base;
        request.toRootPath = to.rootPath;
        request.toPath = checkWorkspaceFilePath(call.toPath);
        request.toName = toFolderName;
        // A command in the sandbox can still have the file open, or have a second name for it. Both folders can be on one disk.
        if (toFolderName !== call.folder) request.copy = true;
    }

    return withCheckoutWriterReservation({
        store: input.store,
        workspace: input.workspace,
        operation,
        holder: input.holder,
        releaseProof: "portal_write_finished",
        localFileOp: true,
        run: (ctx) => runWorkspaceFileCall(
            request,
            filesConfig,
            !READ_ONLY_PORTAL_OPS.has(op) && (ctx.checkoutRefs.length > 0 || input.beforeChange)
                ? { beforeCommit: async () => { await input.beforeChange?.(); await ctx.assertLeaseStillHeld(); } }
                : undefined,
        ),
    });
}

/**
 * Coordinated entry point for canvas file operations (list, stat, read, zip,
 * write, mkdir, delete, move). Enforces `noLinks: true`, pure-read bypass,
 * checkout writer reservations on mutations/moves, and transientEntryPatterns.
 */
export async function runCoordinatedCanvasFileCall(input: {
    store: CheckoutWriterLeaseStore;
    workspace: ToolsSandboxWorkspace;
    holder: CheckoutWriterHolder;
    filesConfig: WorkspaceFilesConfig;
    resolveFolder: (folderName: string) => { base: string; rootPath: string } | null;
    call: WorkspaceFileCall;
    bindingKind?: ToolsSandboxSelection["kind"];
    beforeChange?: () => Promise<void>;
}): Promise<Record<string, any>> {
    return runCoordinatedPortalFileCall({
        ...input,
        noLinks: true,
    });
}

/**
 * Coordinated entry point for management / Workspace-tab Git operations.
 * Reserves checkouts in lexical order before executing Git, defaults to
 * `unrestricted: true` (reserving all writable checkouts), and forwards
 * `workspace.transientEntryPatterns` to filter declared transient entries
 * from Git status.
 */
export async function runCoordinatedWorkspaceGitCall(input: {
    store: CheckoutWriterLeaseStore;
    workspace: ToolsSandboxWorkspace;
    holder: CheckoutWriterHolder;
    folder: string;
    call: Record<string, unknown>;
    runGit: GitRun;
    bindingKind?: ToolsSandboxSelection["kind"];
    unrestricted?: boolean;
    /**
     * True when the Git runner enforces disabled hooks/filters/monitors
     * (e.g. runCanvasCommandLocally with GIT_OVERRIDES + gitSettingsRefusal),
     * proving no background hook process survives exit.
     */
    hooksDisabled?: boolean;
    /**
     * Required `true` to take the zero-reservation read-only Git bypass
     * (`status`/`log`/`show`/`file`/`compare`): attests that the Git runner
     * disables hooks, file-system monitor (`core.fsmonitor=false`), and
     * optional index locks (`GIT_OPTIONAL_LOCKS=0`), preventing hidden
     * checkout writes during read-only queries.
     */
    runnerDisablesSideEffects?: boolean;
}): Promise<Record<string, any>> {
    assertValidLeaseStore(input.store);
    const executionClass = classifyWorkspaceGitOperation(input.call?.what);
    const mutates = executionClass === "write";
    const isUnrestricted = input.unrestricted !== false;
    const operation: CheckoutWriterOperation = {
        kind: "workspace_git",
        folder: input.folder,
        mutates,
        unrestricted: isUnrestricted,
    };
    const transientEntryPatterns = validateTransientEntryPatterns(input.workspace.transientEntryPatterns);

    // read-only Git queries (status/log/show/file/compare) take NO
    // writer reservation ONLY when the caller attests the runner disables hooks,
    // fsmonitor, and optional index locks; otherwise refuse cleanly.
    if (!mutates) {
        if (input.runnerDisablesSideEffects !== true) {
            throw new ToolsSandboxError({
                code: "WORKSPACE_UNSUPPORTED",
                retryable: false,
                message: "read-only workspace Git requires a runner with hooks, fsmonitor, and optional locks disabled (runnerDisablesSideEffects: true)",
            });
        }
        const plan = resolveCheckoutWriterPlan(input.workspace, operation);
        if (!plan.ok) {
            throw new ToolsSandboxError({
                code: plan.code,
                retryable: plan.retryable,
                message: plan.message,
            });
        }
        return workspaceGit(input.runGit, input.call, { transientEntryPatterns });
    }

    assertBindingAccessForPlan(input.bindingKind, input.workspace, operation);
    const provesExited = !isUnrestricted || input.hooksDisabled === true;

    const wrapped = await withCheckoutWriterReservation({
        store: input.store,
        workspace: input.workspace,
        operation,
        holder: input.holder,
        releaseProof: "call_exited",
        run: async () => {
            const value = await workspaceGit(input.runGit, input.call, { transientEntryPatterns });
            return { value, jobTreeState: provesExited ? ("exited" as const) : ("unknown" as const) };
        },
    });
    return wrapped.value;
}

/**
 * Coordinated entry point for declared canvas workspace commands (`op: "run"`).
 * Reserves reachable writable checkouts (all writable by default) under
 * `withCheckoutWriterReservation` and fails closed unless `run` proves exit.
 */
export async function runCoordinatedCanvasCommand<T extends { jobTreeState?: "exited" | "running" | "unknown" }>(input: {
    store: CheckoutWriterLeaseStore;
    workspace: ToolsSandboxWorkspace;
    holder: CheckoutWriterHolder;
    folder: string;
    bindingKind?: ToolsSandboxSelection["kind"];
    canReachAllWritable?: boolean;
    run: () => Promise<T>;
}): Promise<T> {
    assertValidLeaseStore(input.store);
    const operation: CheckoutWriterOperation = {
        kind: "canvas_command",
        folder: input.folder,
        canReachAllWritable: input.canReachAllWritable,
    };
    assertBindingAccessForPlan(input.bindingKind, input.workspace, operation);

    return withCheckoutWriterReservation({
        store: input.store,
        workspace: input.workspace,
        operation,
        holder: input.holder,
        releaseProof: "call_exited",
        run: input.run,
    });
}

/**
 * Best-effort release of any worker-held attach leases for a Shared sandbox member
 * that has permanently detached or been deleted (prevents up to 40-minute WORKSPACE_BUSY
 * stalls when the empty Shared sandbox is subsequently deleted).
 */
export async function releaseDetachedMemberSandboxWorkspaceLeases(
    provider: WorkspaceProvider | null | undefined,
    opts: {
        sessionId: string;
        sandboxId: string;
        workspaceRef: string;
        owner: WorkspaceSandboxOwner;
        providerId: string;
        profileId?: string;
        profileRevision?: string;
        signal?: AbortSignal;
    },
): Promise<void> {
    if (!provider || typeof provider.release !== "function" || typeof provider.describeForSandbox !== "function") return;
    if (!opts.workspaceRef) return;
    const owner = normalizeWorkspaceSandboxOwner(opts.owner);
    if (!owner) return;
    let described: WorkspaceSandboxDescribeResult;
    try {
        described = await describeWorkspaceForSandbox(provider, {
            owner,
            target: { lifetime: "shared", sandboxId: opts.sandboxId, workspaceRef: opts.workspaceRef },
            providerId: opts.providerId,
            profileId: opts.profileId ?? "",
            profileRevision: opts.profileRevision ?? "",
            signal: opts.signal ?? new AbortController().signal,
        }, { forRelease: true });
    } catch {
        return;
    }
    if (!described.ok || !Array.isArray(described.folderSpecs)) return;
    for (const spec of described.folderSpecs) {
        if (!spec?.root) continue;
        await provider.release({
            sessionId: opts.sessionId,
            rootSessionId: opts.sessionId,
            workspace: { schema: 1, root: spec.root, ...(spec.folder ? { folder: spec.folder } : {}) },
            revision: 1,
            workerNodeId: "",
            turnIndex: -1,
            reason: "ended",
            workspaceRef: opts.workspaceRef,
            owner,
        }).catch(() => {});
    }
}
