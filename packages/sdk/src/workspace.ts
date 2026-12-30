/**
 * Session workspace attach (docs/proposals/session-workspaces.md, sections
 * 4.1, 4.2 and 4.4).
 *
 * Before each turn of a workspace session, on the worker that runs it:
 *   1. List the roots again (never cached across turns).
 *   2. Ask the provider to make the folder ready here (`ensureAttached`).
 *   3. Check the attach path out of process (workspace-check.ts).
 * Steps 1 and 2 share one deadline. PilotSwarm cannot stop a provider that
 * blocks its event loop; it can only stop waiting for one that is slow.
 */
import crypto from "node:crypto";
import path from "node:path";
import {
    WORKSPACE_ERROR_CODES,
    type SessionWorkspace,
    type SessionWorkspaceExtra,
    type WorkspaceAdopt,
    type WorkspaceAttachRequest,
    type WorkspaceAttachResult,
    type WorkspaceDefaults,
    type WorkspaceDefaultsContext,
    type WorkspaceDefaultsRecord,
    type WorkspaceExtraAttach,
    type WorkspaceProvider,
    type WorkspaceReleaseReason,
    type WorkflowWorkspace,
    type WorkspaceFolderToShow,
    type WorkspaceFoldersToShowRequest,
    type WorkspaceReleaseRequest,
    type WorkspaceRoot,
} from "./types.js";
import {
    ToolsSandboxError,
    validateWorkspaceSandboxCapabilities,
    type ToolsSandboxDirectory,
    type ToolsSandboxFolder,
    type ToolsSandboxWorkspace,
    type WorkspaceSandboxDescribeRequest,
    type WorkspaceSandboxDescribeResult,
    type WorkspaceSandboxFolderSpec,
    type WorkspaceSandboxOwner,
    type WorkspaceSandboxRefusal,
    type WorkspaceSandboxReleaseRequest,
    type WorkspaceSandboxReleaseResult,
    type WorkspaceSandboxRetainRequest,
    type WorkspaceSandboxRetainResult,
    isBelowSandboxHomeFolder,
} from "./tools-sandbox.js";
import {
    assertAuthorizedWorkspaceSandboxOwner,
    assertManagedCheckoutAccess,
    assertProviderSupportsWorkspaceRef,
    computeToolsSandboxWorkspaceRevision,
    isOpaqueWorkspaceRef,
    refuseManagedHomeSubFolder,
    validateToolsSandboxDirectory,
    validateToolsSandboxWorkspace,
    workspaceFolderRefs,
} from "./tools-sandbox-workspace.js";
import {
    checkDefaultFolder,
    checkWorkspacePath,
    extraFolderRecord,
    foldersOverlap,
    isManagedHomeSubFolderRefusal,
    isRequiredWorkspaceExtra,
    validateWorkspaceText,
    workingFolderOf,
    DEFAULT_PATH_CHECK_TIMEOUT_MS,
    type RepoScan,
} from "./workspace-check.js";
import {
    applyWorkspaceDefaults,
    defaultsRecordOf,
    hasSandboxFolders,
    normalizeSandboxDefaultsRecord,
    workflowWorkspaceDefaults,
    type WorkspaceWithDefaults,
} from "./workspace-defaults.js";
export {
    applyWorkspaceDefaults,
    defaultsRecordOf,
    hasSandboxFolders,
    normalizeSandboxDefaultsRecord,
    workflowWorkspaceDefaults,
    type WorkspaceWithDefaults,
};
import { raceWithTimeoutAndSignal } from "./null-tools-sandbox.js";
import { WORKSPACE_ORCHESTRATION_MIN_VERSION } from "./orchestration-version.js";

export const DEFAULT_ATTACH_TIMEOUT_MS = 30_000;

/**
 * The partial-changes note: what a workspace turn is told when an earlier
 * attempt of it ran, failed or was lost with its worker (section 4.7).
 */
export const WORKSPACE_PARTIAL_CHANGES_NOTE = "An earlier attempt may have changed files. Check `git status` first.";

/**
 * Whether the orchestration that scheduled a turn applies workspace
 * changes (1.0.80 and later). An older one drops the result of
 * set_session_workspace, so its turns do not get the workspace tools. The
 * version comes from the activity context; without one, the answer is yes.
 */
export function orchestrationSupportsWorkspaces(version: unknown): boolean {
    const parts = (text: unknown) => {
        const match = typeof text === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(text.trim()) : null;
        return match ? match.slice(1).map(Number) : null;
    };
    const have = parts(version);
    const need = parts(WORKSPACE_ORCHESTRATION_MIN_VERSION)!;
    if (!have) return true;
    for (let i = 0; i < 3; i += 1) {
        if (have[i] !== need[i]) return have[i] > need[i];
    }
    return true;
}

/**
 * The provider for a deployment without application code: fixed roots,
 * `path` = root path + folder, and nothing adopted.
 */
export function createBuiltInWorkspaceProvider(roots: WorkspaceRoot[]): WorkspaceProvider {
    const seen = new Set<string>();
    const list = roots.map((root) => {
        if (!root || typeof root.name !== "string" || !root.name) throw new Error("workspaceRoots: every root needs a name");
        if (typeof root.path !== "string" || !path.isAbsolute(root.path)) {
            throw new Error(`workspaceRoots: root "${root.name}" needs an absolute path`);
        }
        if (seen.has(root.name)) throw new Error(`workspaceRoots: root "${root.name}" is listed twice`);
        seen.add(root.name);
        return { name: root.name, path: root.path };
    });
    return {
        async listRoots() {
            return list.map((root) => ({ ...root }));
        },
        async ensureAttached(req) {
            const root = list.find((candidate) => candidate.name === req.workspace.root);
            if (!root) {
                return { ok: false, code: WORKSPACE_ERROR_CODES.ROOT_UNKNOWN, message: `workspace root "${req.workspace.root}" is not configured on this worker` };
            }
            return { ok: true, path: req.workspace.folder ? path.join(root.path, req.workspace.folder) : root.path };
        },
    };
}

export type WorkspacePreparation =
    | {
        ok: true;
        root: WorkspaceRoot;
        /** The provider's path: what the CLI gets as its working directory. */
        path: string;
        /** The same folder with every symlink resolved. */
        realPath: string;
        /** What to adopt from the checkout. Undefined means nothing. */
        adopt?: WorkspaceAdopt;
        /** The repo agents and skills read for adoption; only when adopt asks for them. */
        repo?: RepoScan;
        /** The provider says the folder is mounted read-only. */
        readOnly?: boolean;
        /** Tool sandboxes can write the folder, so nothing is adopted from it. */
        sandboxWritable?: boolean;
        /** The provider's note for the model (WorkspaceAttachResult.notice), trimmed. */
        notice?: string;
        /** True when prepared for a managed sandbox under strict symlink-confined O_NOFOLLOW adoption. */
        strictNoFollow?: boolean;
    }
    | { ok: false; code: string; message: string; retryAfterMs?: number };

type Failure = Extract<WorkspacePreparation, { ok: false }>;

function failure(code: string, message: string, retryAfterMs?: number): Failure {
    return retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? { ok: false, code, message, retryAfterMs: Math.floor(retryAfterMs) }
        : { ok: false, code, message };
}

function normalizeAdopt(adopt: unknown): WorkspaceAdopt | undefined {
    if (!adopt || typeof adopt !== "object") return undefined;
    const raw = adopt as Record<string, unknown>;
    return {
        agents: raw.agents === true, skills: raw.skills === true, instructions: raw.instructions === true,
        ...(raw.folder === true ? { folder: true } : {}),
    };
}

/** Resolves to the value, or to `onTimeout()` when the deadline passes first. */
function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), ms);
    });
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** The roots a provider serves, or an error if it cannot say. */
export async function listWorkspaceRoots(
    provider: WorkspaceProvider | null | undefined,
    timeoutMs = DEFAULT_ATTACH_TIMEOUT_MS,
    wanted?: string,
): Promise<{ ok: true; roots: WorkspaceRoot[]; unanswered?: Error } | Failure> {
    if (!provider) return { ok: true, roots: [] };
    const timedOut = Symbol("timeout");
    try {
        const roots = await withDeadline<WorkspaceRoot[] | typeof timedOut>(
            Promise.resolve().then(() => provider.listRoots(wanted)),
            timeoutMs,
            () => timedOut,
        );
        if (roots === timedOut) return failure(WORKSPACE_ERROR_CODES.ATTACH_TIMEOUT, `listRoots gave no answer within ${timeoutMs} ms`);
        if (!Array.isArray(roots)) return failure(WORKSPACE_ERROR_CODES.ATTACH_FAILED, "listRoots did not return a list");
        return {
            ok: true,
            roots: roots
                .filter((root) => root && typeof root.name === "string" && typeof root.path === "string")
                .map((root) => ({ name: root.name, path: root.path })),
            ...("unanswered" in roots ? { unanswered: roots.unanswered as Error } : {}),
        };
    } catch (error: any) {
        return failure(WORKSPACE_ERROR_CODES.ATTACH_FAILED, `listRoots failed: ${error?.message ?? error}`);
    }
}

/** Check a record against the provider's current roots (the worker-side root rule). */
export async function checkWorkspaceRoot(
    provider: WorkspaceProvider | null | undefined,
    workspace: SessionWorkspace,
    timeoutMs = DEFAULT_ATTACH_TIMEOUT_MS,
): Promise<{ ok: true; root: WorkspaceRoot } | Failure> {
    const listed = await listWorkspaceRoots(provider, timeoutMs, workspace.root);
    if (!listed.ok) return listed;
    const root = listed.roots.find((candidate) => candidate.name === workspace.root);
    if (!root) {
        if (listed.unanswered) return failure(WORKSPACE_ERROR_CODES.ATTACH_FAILED, `listRoots failed: ${listed.unanswered.message}`);
        return failure(WORKSPACE_ERROR_CODES.ROOT_UNKNOWN, provider
            ? `workspace root "${workspace.root}" is not served by this worker's provider`
            : "this worker has no workspace provider or workspace roots");
    }
    return { ok: true, root };
}

/**
 * Make a session's workspace ready on this worker: roots, attach, path check.
 * Never throws. A failure carries the code the session is held with.
 */
export async function prepareWorkspace(
    provider: WorkspaceProvider | null | undefined,
    req: WorkspaceAttachRequest,
    opts: {
        attachTimeoutMs?: number; checkTimeoutMs?: number; onAttach?: (req: WorkspaceAttachRequest) => void;
        /** An extra folder that may adopt: the deployment's default home folder (section 4.11). */
        adoptExtra?: boolean;
    } = {},
): Promise<WorkspacePreparation> {
    const attachTimeoutMs = opts.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS;
    const text = validateWorkspaceText(req.workspace);
    if (!text.ok) return failure(text.code, text.message);
    if (req.workspaceRef !== undefined) {
        if (req.toolsSandboxKind === "null") {
            try {
                assertManagedCheckoutAccess({ bindingKind: "null", checkoutRef: req.workspaceRef });
            } catch (error: any) {
                return failure(error?.code || "WORKSPACE_FORBIDDEN", String(error?.message ?? error));
            }
        }
        try {
            assertProviderSupportsWorkspaceRef(provider, req.workspaceRef);
        } catch (error: any) {
            const code = typeof error?.code === "string" && error.code ? error.code : "WORKSPACE_UNSUPPORTED";
            return failure(code, String(error?.message ?? "workspace provider does not support workspaceRef"));
        }
    }
    if (req.toolsSandboxKind === "dedicated" || req.toolsSandboxKind === "shared") {
        const refused = await refuseManagedHomeSubFolder(provider, req, workspaceFolderRefs(workingFolderOf(text.workspace)));
        if (refused) return failure(refused.code, refused.message, refused.retryAfterMs);
    }
    // The provider attaches one folder per call: the working folder here,
    // or one extra folder (req.attachment names it). Never the whole record.
    const workspace = workingFolderOf(text.workspace);
    const isExtra = typeof req.attachment === "string" && req.attachment.length > 0;
    const startedAt = Date.now();
    const rootCheck = await checkWorkspaceRoot(provider, workspace, attachTimeoutMs);
    if (!rootCheck.ok) return rootCheck;
    const remainingMs = Math.max(1, attachTimeoutMs - (Date.now() - startedAt));

    const timedOut: unique symbol = Symbol("timeout");
    let attached: WorkspaceAttachResult | typeof timedOut;
    const attachRequest = { ...req, workspace };
    opts.onAttach?.(attachRequest);
    try {
        attached = await withDeadline<WorkspaceAttachResult | typeof timedOut>(
            Promise.resolve().then(() => provider!.ensureAttached(attachRequest)),
            remainingMs,
            () => timedOut,
        );
    } catch (error: any) {
        return failure(WORKSPACE_ERROR_CODES.ATTACH_FAILED, `ensureAttached failed: ${error?.message ?? error}`);
    }
    if (attached === timedOut) {
        return failure(WORKSPACE_ERROR_CODES.ATTACH_TIMEOUT, `ensureAttached gave no answer within ${attachTimeoutMs} ms`);
    }
    if (!attached || typeof attached !== "object") {
        return failure(WORKSPACE_ERROR_CODES.ATTACH_FAILED, "ensureAttached returned no result");
    }
    if (attached.ok !== true) {
        const code = typeof (attached as any).code === "string" && (attached as any).code
            ? (attached as any).code : WORKSPACE_ERROR_CODES.ATTACH_FAILED;
        return failure(code, String((attached as any).message ?? code), (attached as any).retryAfterMs);
    }
    if (typeof attached.path !== "string" || !path.isAbsolute(attached.path)) {
        return failure(WORKSPACE_ERROR_CODES.ATTACH_FAILED, "ensureAttached returned ok without an absolute path");
    }

    // Nothing is adopted from an extra folder (section 4.10), except the
    // deployment's default home folder (4.11). The CLI reads instruction
    // files only from its working folder, so an extra folder's are read here.
    const isManagedSandbox = req.toolsSandboxKind === "dedicated" || req.toolsSandboxKind === "shared";
    // A sandbox could have written every file of such a folder: nothing in it is followed.
    let sandboxWritable = attached.sandboxWritable === true;
    const adopt = (isExtra && !opts.adoptExtra) || sandboxWritable ? undefined : normalizeAdopt(attached.adopt);
    const collect = adopt && (adopt.agents || adopt.skills || adopt.instructions)
        ? {
            agents: adopt.agents, skills: adopt.skills, instructions: adopt.instructions,
            ...(adopt.folder ? { folder: true } : {}),
            ...((isExtra || isManagedSandbox) && adopt.instructions ? { instructionText: true } : {}),
            ...(isManagedSandbox && adopt.skills ? { skillContent: true } : {}),
            ...(isManagedSandbox ? { strictNoFollow: true } : {}),
        }
        : undefined;
    const checked = await checkWorkspacePath({
        rootName: rootCheck.root.name,
        rootPath: rootCheck.root.path,
        path: attached.path,
        timeoutMs: opts.checkTimeoutMs ?? DEFAULT_PATH_CHECK_TIMEOUT_MS,
        ...(collect ? { collect } : {}),
        ...(isManagedSandbox ? { queue: req.owner ? `${req.owner.provider}:${req.owner.subject}` : req.rootSessionId } : {}),
    });
    if (!checked.ok) return failure(checked.code, checked.message);
    // Also when the provider does not say it, for example because it knows no sandboxes any more.
    if (!isManagedSandbox && isBelowSandboxHomeFolder(checked.realPath)) sandboxWritable = true;
    return {
        ok: true,
        root: rootCheck.root,
        path: path.normalize(attached.path),
        realPath: checked.realPath,
        ...(adopt && !sandboxWritable ? { adopt } : {}),
        ...(checked.repo && !sandboxWritable ? { repo: checked.repo } : {}),
        ...(attached.readOnly === true ? { readOnly: true } : {}),
        ...(sandboxWritable ? { sandboxWritable: true } : {}),
        ...(providerNotice(attached.notice) ? { notice: providerNotice(attached.notice) } : {}),
        ...(isManagedSandbox ? { strictNoFollow: true } : {}),
    };
}

/** The longest provider notice a turn carries; the rest is cut. */
export const MAX_WORKSPACE_NOTICE_CHARS = 4_000;

/** A provider's notice as the model gets it: a trimmed string, or nothing. */
function providerNotice(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const text = value.trim();
    if (!text) return undefined;
    return text.length > MAX_WORKSPACE_NOTICE_CHARS ? `${text.slice(0, MAX_WORKSPACE_NOTICE_CHARS)}…` : text;
}

export type WorkspaceExtraPreparation =
    | {
        name: string; required: boolean; ok: true; attach: WorkspaceExtraAttach; notice?: string;
        /** Only for the folder named by opts.adoptFrom: what it adopts, and what the check read. */
        adopt?: WorkspaceAdopt; repo?: RepoScan; strictNoFollow?: boolean;
    }
    | { name: string; required: boolean; root: string; folder?: string; ok: false; code: string; message: string; retryAfterMs?: number };

/**
 * Make the extra folders of a record ready on this worker (section 4.10):
 * one prepareWorkspace per folder, in parallel, each with its own deadline
 * and `attachment` set to its name. Nothing is adopted from them. `names`
 * limits the work to those folders; by default every extra folder.
 */
export async function prepareWorkspaceExtras(
    provider: WorkspaceProvider | null | undefined,
    req: WorkspaceAttachRequest,
    opts: {
        attachTimeoutMs?: number; checkTimeoutMs?: number; onAttach?: (req: WorkspaceAttachRequest) => void; names?: string[];
        /** The one extra folder that may adopt: the deployment's default home folder (section 4.11). */
        adoptFrom?: string;
    } = {},
): Promise<WorkspaceExtraPreparation[]> {
    const extras = req.workspace.extra ?? {};
    const names = (opts.names ?? Object.keys(extras)).filter((name) => extras[name]).sort();
    return Promise.all(names.map(async (name): Promise<WorkspaceExtraPreparation> => {
        const extra = extras[name];
        const required = isRequiredWorkspaceExtra(extra);
        const { adoptFrom: _adoptFrom, names: _names, ...attachOpts } = opts;
        const prepared = await prepareWorkspace(provider, { ...req, workspace: extraFolderRecord(extra), attachment: name },
            { ...attachOpts, ...(opts.adoptFrom === name ? { adoptExtra: true } : {}) });
        if (!prepared.ok) {
            return {
                name, required, root: extra.root, ...(extra.folder ? { folder: extra.folder } : {}),
                ok: false, code: prepared.code, message: prepared.message,
                ...(prepared.retryAfterMs !== undefined ? { retryAfterMs: prepared.retryAfterMs } : {}),
            };
        }
        return {
            name, required, ok: true,
            attach: {
                name,
                root: prepared.root.name,
                ...(extra.folder ? { folder: extra.folder } : {}),
                rootPath: prepared.root.path,
                path: prepared.path,
                realPath: prepared.realPath,
                required,
                ...(prepared.readOnly ? { readOnly: true } : {}),
            },
            ...(prepared.notice ? { notice: prepared.notice } : {}),
            ...(opts.adoptFrom === name && prepared.adopt ? { adopt: prepared.adopt } : {}),
            ...(opts.adoptFrom === name && prepared.repo ? { repo: prepared.repo } : {}),
            ...(prepared.strictNoFollow ? { strictNoFollow: true } : {}),
        };
    }));
}

/**
 * Serve several kinds of roots from one worker, which has one provider:
 * each call goes to the provider that lists the request's root. Root names
 * must be unique across the providers; a name two of them list fails the
 * attach. Example: repo clones from the repo provider, plus a log share
 * from the built-in provider.
 */
/**
 * Single source of truth for building the sandbox folder-spec list from a
 * session workspace record and defaults record. Delegates directly to
 * `applyWorkspaceDefaults` — the exact same decision used by the workspace
 * answer (`defaultsRecordOf`) and worker attach — so skipped defaults (overlap
 * with the working folder, overlap with an explicit extra, name clash, invalid
 * default, or missing working folder) never enter the sandbox folder list.
 */
function resolveSandboxFolderSpecsWithMeta(
    workspace: SessionWorkspace | null | undefined,
    defaults: WorkspaceDefaultsRecord | null | undefined,
): { specs: WorkspaceSandboxFolderSpec[]; defaultExtraNames: Set<string> } {
    const applied = applyWorkspaceDefaults(workspace ?? null, workflowWorkspaceDefaults(defaults));
    const effective = applied.workspace;
    if (!effective) return { specs: [], defaultExtraNames: new Set() };

    const specs: WorkspaceSandboxFolderSpec[] = [];
    const defaultExtraNames = new Set<string>(applied.defaultNames);
    const workingIsDefaultHome = !workspace && applied.homeIsWorkingFolder;
    specs.push({
        name: workingIsDefaultHome ? (defaults?.workingFolder?.name ?? "home") : "work",
        root: effective.root,
        ...(effective.folder ? { folder: effective.folder } : {}),
        required: true,
        isWorking: true,
        ...(workingIsDefaultHome ? { home: true } : {}),
        // Without the home, the session has no folders at all. So the home can be away only if no other default folder is required.
        ...(workingIsDefaultHome && defaults?.workingFolder?.required !== true && !Object.values(effective.extra ?? {}).some(isRequiredWorkspaceExtra)
            ? { mayBeAway: true as const } : {}),
    });
    for (const [name, extra] of Object.entries(effective.extra ?? {})) {
        specs.push({
            name,
            root: extra.root,
            ...(extra.folder ? { folder: extra.folder } : {}),
            required: isRequiredWorkspaceExtra(extra),
            isWorking: false,
            ...(name === applied.homeExtra ? { home: true } : {}),
        });
    }
    // Required folders first: a folder that a required and an optional one both need belongs to the required one.
    specs.sort((a, b) => Number(b.required) - Number(a.required));
    return { specs, defaultExtraNames };
}

const askedFolders = (specs: readonly WorkspaceSandboxFolderSpec[]) => specs.filter((spec) => !spec.required && !spec.isWorking);

export function resolveSandboxFolderSpecs(
    workspace: SessionWorkspace | null | undefined,
    defaults: WorkspaceDefaultsRecord | null | undefined,
): WorkspaceSandboxFolderSpec[] {
    return resolveSandboxFolderSpecsWithMeta(workspace, defaults).specs;
}

/** An optional folder that gives no answer in this time is away. It is less than the time of a whole description, so the required folders keep theirs. */
const OPTIONAL_FOLDER_TIMEOUT_MS = 10_000;

export function combineWorkspaceProviders(providers: WorkspaceProvider[], limits: { optionalFolderTimeoutMs?: number } = {}): WorkspaceProvider {
    const list = providers.filter(Boolean);
    const timeoutMs = limits.optionalFolderTimeoutMs ?? OPTIONAL_FOLDER_TIMEOUT_MS;
    const inTime = <T>(what: string, run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) =>
        raceWithTimeoutAndSignal(run, { timeoutMs, signal, makeTimeoutError: () => new Error(`${what} gave no answer within ${timeoutMs} ms`) });
    const rootsOf = async (provider: WorkspaceProvider): Promise<WorkspaceRoot[]> => {
        const roots = await provider.listRoots();
        return Array.isArray(roots) ? roots : [];
    };
    /** The provider of a root. One that fails or hangs does not matter when another one has the root. */
    const route = async (rootName: string): Promise<WorkspaceProvider | null> => {
        const answers = list.map(async (provider) => ((await rootsOf(provider)).some((root) => root?.name === rootName) ? provider : null));
        const found = await Promise.any(answers.map(async (answer) => (await answer) ?? Promise.reject(null))).catch(() => null);
        return found ?? (await Promise.all(answers)).find(Boolean) ?? null;
    };
    const mergeTransientPatterns = (...lists: Array<readonly string[] | undefined>): string[] | undefined => {
        const merged = new Set<string>();
        for (const list of lists) {
            if (!Array.isArray(list)) continue;
            for (const p of list) merged.add(p);
        }
        return merged.size > 0 ? [...merged].sort() : undefined;
    };

    // The first provider's home wins; extra folders merge by name, the
    // first provider's winning.
    const combinedDefaultFolders = list.some((provider) => provider.defaultFolders)
        ? async (ctx: WorkspaceDefaultsContext): Promise<WorkspaceDefaults | null> => {
            let home: WorkspaceDefaults["home"];
            const extra: NonNullable<WorkspaceDefaults["extra"]> = {};
            for (const provider of list) {
                const defaults = provider.defaultFolders ? await provider.defaultFolders(ctx) : null;
                if (!defaults) continue;
                if (!home && defaults.home) home = defaults.home;
                for (const [name, value] of Object.entries(defaults.extra ?? {})) {
                    if (!Object.prototype.hasOwnProperty.call(extra, name)) extra[name] = value;
                }
            }
            if (!home && Object.keys(extra).length === 0) return null;
            return { ...(home ? { home } : {}), ...(Object.keys(extra).length > 0 ? { extra } : {}) };
        }
        : undefined;

    interface DescribeBase {
        owner: WorkspaceSandboxOwner;
        providerId: string;
        profileId: string;
        profileRevision: string;
        sandboxId: string;
        sessionId: string;
        rootSessionId: string;
        signal: AbortSignal;
    }
    const canBeAway = (spec: WorkspaceSandboxFolderSpec) => (spec.isWorking ? spec.mayBeAway === true : !spec.required);
    const describeSingleSpec = async (
        spec: WorkspaceSandboxFolderSpec,
        baseReq: DescribeBase,
    ): Promise<
        | { ok: true; folder: ToolsSandboxFolder; extraFolders: ToolsSandboxFolder[]; workingDirectory: ToolsSandboxDirectory | null; workspaceRef: string; held: boolean; describedSpec: WorkspaceSandboxFolderSpec | null; transientEntryPatterns?: readonly string[] }
        | { ok: true; omitted: true }
        | { ok: false; code: any; message: string; retryable: boolean; retryAfterMs?: number }
    > => {
        // An optional folder never holds a sandbox back, whatever the reason. Only the rule about sub-folders of the home stays a refusal.
        const refused = (refusal: WorkspaceSandboxRefusal): WorkspaceSandboxRefusal | { ok: true; omitted: true } =>
            !spec.required && !spec.isWorking && !baseReq.signal.aborted && !isManagedHomeSubFolderRefusal(refusal) ? { ok: true, omitted: true } : refusal;
        let held = false;
        const ask = async (signal: AbortSignal): Promise<WorkspaceSandboxDescribeResult> => {
            const provider = await route(spec.root);
            held = typeof provider?.releaseSandbox === "function";
            if (!provider) {
                return { ok: false, code: "WORKSPACE_NOT_FOUND", message: `workspace root "${spec.root}" is not served by any provider`, retryable: false };
            }
            if (typeof provider.describeForSandbox !== "function") {
                return { ok: false, code: "WORKSPACE_UNSUPPORTED", message: `provider for root "${spec.root}" does not implement describeForSandbox`, retryable: false };
            }
            const singleWorkspace: SessionWorkspace = {
                schema: 1,
                root: spec.root,
                ...(spec.folder ? { folder: spec.folder } : {}),
            };
            return await provider.describeForSandbox({
                owner: baseReq.owner,
                providerId: baseReq.providerId,
                profileId: baseReq.profileId,
                profileRevision: baseReq.profileRevision,
                target: {
                    lifetime: "dedicated",
                    sandboxId: baseReq.sandboxId,
                    sessionId: baseReq.sessionId,
                    rootSessionId: baseReq.rootSessionId,
                    workspace: singleWorkspace,
                    defaults: null,
                },
                signal,
            });
        };
        let res: WorkspaceSandboxDescribeResult;
        try {
            res = canBeAway(spec) ? await inTime(`folder "${spec.name}"`, ask, baseReq.signal) : await ask(baseReq.signal);
        } catch (error: any) {
            if (!canBeAway(spec) || baseReq.signal.aborted) throw error;
            return refused({ ok: false, code: "WORKSPACE_UNAVAILABLE", message: String(error?.message ?? error), retryable: true });
        }
        if (!res.ok) return refused(res);
        if (!res.workspace || res.workspace.folders.length === 0) {
            return refused({ ok: false, code: "WORKSPACE_NOT_FOUND", message: `folder "${spec.name}" could not be resolved`, retryable: false });
        }
        const rawFolder = res.workspace.folders[0];
        const folder: ToolsSandboxFolder = {
            ...rawFolder,
            name: spec.name,
            required: spec.required,
        };
        const extraFolders = res.workspace.folders.slice(1).map((folder) => ({ ...folder, required: spec.required && folder.required }));
        const workingDirectory = spec.isWorking && res.workspace.workingDirectory
            ? { folder: spec.name, relativePath: res.workspace.workingDirectory.relativePath }
            : null;
        const childSpec = Array.isArray(res.folderSpecs) && res.folderSpecs.length > 0 ? res.folderSpecs[0] : null;
        // Never fabricate a folderSpec from unchecked caller spec.folder when the child
        // provider did not return provider-verified folderSpecs.
        const describedSpec: WorkspaceSandboxFolderSpec | null = childSpec
            ? {
                name: spec.name,
                root: childSpec.root,
                ...(typeof childSpec.folder === "string" && childSpec.folder.length > 0 ? { folder: childSpec.folder } : {}),
                required: spec.required,
                isWorking: spec.isWorking,
                ...(spec.home === true ? { home: true } : {}),
            }
            : null;
        return {
            ok: true,
            folder,
            extraFolders,
            workingDirectory,
            workspaceRef: res.workspace.workspaceRef,
            held,
            describedSpec,
            ...(res.workspace.transientEntryPatterns ? { transientEntryPatterns: res.workspace.transientEntryPatterns } : {}),
        };
    };

    /** The folder where a member starts, or the sandbox's own when the member's is an optional one that is away. */
    const startFolder = (
        wanted: ToolsSandboxDirectory | null, names: Set<string>, missing: readonly WorkspaceSandboxFolderSpec[], own: ToolsSandboxDirectory | null,
    ): ToolsSandboxDirectory | null => (
        wanted === null ? null : missing.some((spec) => spec.name === wanted.folder) ? own : validateToolsSandboxDirectory(wanted, names));

    const hasDescribe = list.some((provider) => typeof provider.describeForSandbox === "function");
    /** Describes folders. The optional ones are asked beside the others, so they take no time from them. The first refusal is the whole answer. */
    const describeSpecs = async (specs: readonly WorkspaceSandboxFolderSpec[], baseReq: DescribeBase) => {
        const answers = new Map(specs.filter((spec) => !spec.isWorking && canBeAway(spec)).map((spec) => [spec, describeSingleSpec(spec, baseReq)]));
        for (const answer of answers.values()) answer.catch(() => {});
        const described: Array<[WorkspaceSandboxFolderSpec, Awaited<ReturnType<typeof describeSingleSpec>>]> = [];
        for (const spec of specs) {
            if (answers.has(spec)) continue;
            const desc = await describeSingleSpec(spec, baseReq);
            if (!desc.ok) return [[spec, desc]] as typeof described;
            answers.set(spec, Promise.resolve(desc));
        }
        for (const spec of specs) described.push([spec, await answers.get(spec)!]);
        return described;
    };

    const showing = list.filter((provider) => typeof provider.foldersToShow === "function");
    const hasRetain = list.some((provider) => typeof provider.retainForSandbox === "function");
    const hasReleaseSandbox = list.some((provider) => typeof provider.releaseSandbox === "function");

    return {
        async listRoots(wanted) {
            const all: WorkspaceRoot[] = [];
            const seen = new Set<string>();
            const lists = list.map(rootsOf);
            // Nobody waits long for a provider that hangs. But the provider of the wanted root has all the time that the caller gives.
            const found = wanted === undefined ? Promise.resolve()
                : Promise.any(lists.map(async (roots) => ((await roots).some((root) => root?.name === wanted) ? undefined : Promise.reject(null)))).catch(() => {});
            const answers = await Promise.allSettled(lists.map((roots) => Promise.race([roots, found.then(() => inTime("listRoots", () => roots))])));
            for (const answer of answers) {
                for (const root of answer.status === "fulfilled" ? answer.value : []) {
                    if (seen.has(root.name)) throw new Error(`workspace root "${root.name}" is listed by two providers`);
                    seen.add(root.name);
                    all.push({ name: root.name, path: root.path });
                }
            }
            const failed = answers.find((answer) => answer.status === "rejected");
            if (!failed) return all;
            if (all.length === 0) throw failed.reason;
            // The folders of the others can be used. listWorkspaceRoots passes this on, for a root that is not in the list.
            return Object.defineProperty(all, "unanswered", { value: failed.reason });
        },
        async ensureAttached(req) {
            const provider = await route(req.workspace.root);
            if (!provider) {
                return { ok: false, code: WORKSPACE_ERROR_CODES.ROOT_UNKNOWN, message: `workspace root "${req.workspace.root}" is not served by any provider on this worker` };
            }
            if (req.workspaceRef !== undefined) {
                if (req.toolsSandboxKind === "null") {
                    try {
                        assertManagedCheckoutAccess({ bindingKind: "null", checkoutRef: req.workspaceRef });
                    } catch (error: any) {
                        return { ok: false, code: error?.code ?? "WORKSPACE_FORBIDDEN", message: String(error?.message ?? error) };
                    }
                }
                if (!isOpaqueWorkspaceRef(req.workspaceRef)) {
                    return { ok: false, code: "INVALID_INPUT", message: "WorkspaceAttachRequest.workspaceRef must be an opaque reference" };
                }
                try {
                    validateWorkspaceSandboxCapabilities(provider, "shared");
                } catch (error: any) {
                    return { ok: false, code: error?.code ?? "WORKSPACE_UNSUPPORTED", message: String(error?.message ?? error) };
                }
            }
            return provider.ensureAttached(req);
        },
        async release(req: WorkspaceReleaseRequest) {
            const provider = await route(req.workspace.root);
            await provider?.release?.(req);
        },
        ...(combinedDefaultFolders ? { defaultFolders: combinedDefaultFolders } : {}),
        ...(hasRetain ? {
            async retainForSandbox(req: WorkspaceSandboxRetainRequest): Promise<WorkspaceSandboxRetainResult> {
                if (req.signal?.aborted) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "workspace retain was aborted", retryable: true };
                }
                const ownerErr = assertAuthorizedWorkspaceSandboxOwner(req.owner);
                if (ownerErr) return ownerErr;
                const { specs, defaultExtraNames } = resolveSandboxFolderSpecsWithMeta(req.workspace, req.defaults);
                if (specs.length === 0) {
                    const holder = list.find((p) => typeof p.retainForSandbox === "function");
                    if (!holder) {
                        return { ok: false, code: "WORKSPACE_UNSUPPORTED", message: "no child provider implements retainForSandbox", retryable: false };
                    }
                    const res = await holder.retainForSandbox!({ ...req, workspace: null, defaults: null, folderSpecs: [] });
                    if (!res.ok) return res;
                    return { ok: true, workspaceRef: res.workspaceRef, workspace: null, folderSpecs: [], ...(res.root ? { root: res.root } : {}) };
                }

                const primary = specs[0];
                const primaryProvider = await route(primary.root);
                if (!primaryProvider) {
                    return { ok: false, code: "WORKSPACE_NOT_FOUND", message: `workspace root "${primary.root}" is not served by any provider`, retryable: false };
                }
                if (typeof primaryProvider.retainForSandbox !== "function") {
                    const holder = list.find((p) => typeof p.retainForSandbox === "function");
                    if (!holder) {
                        return { ok: false, code: "WORKSPACE_UNSUPPORTED", message: `provider for root "${primary.root}" does not implement retainForSandbox`, retryable: false };
                    }
                    const folders: ToolsSandboxFolder[] = [];
                    const seenFolderNames = new Set<string>();
                    const transientLists: Array<readonly string[] | undefined> = [];
                    let workingDirectory: ToolsSandboxDirectory | null = null;
                    for (const [spec, desc] of await describeSpecs(specs, {
                        owner: req.owner,
                        providerId: req.providerId,
                        profileId: req.profileId,
                        profileRevision: req.profileRevision,
                        sandboxId: req.sandboxId,
                        sessionId: req.sandboxId,
                        rootSessionId: req.sandboxId,
                        signal: req.signal,
                    })) {
                        if (!desc.ok) return desc;
                        if ("omitted" in desc) continue;
                        if (desc.transientEntryPatterns) transientLists.push(desc.transientEntryPatterns);
                        if (!seenFolderNames.has(desc.folder.name)) {
                            seenFolderNames.add(desc.folder.name);
                            folders.push(desc.folder);
                        }
                        for (const depFolder of desc.extraFolders) {
                            if (!seenFolderNames.has(depFolder.name)) {
                                seenFolderNames.add(depFolder.name);
                                folders.push(depFolder);
                            }
                        }
                        if (desc.workingDirectory && !workingDirectory) {
                            workingDirectory = desc.workingDirectory;
                        }
                    }
                    if (folders.length === 0 || !workingDirectory) {
                        return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `primary folder "${primary.name}" could not be resolved for sandbox retention`, retryable: true };
                    }
                    const holderRetain = await holder.retainForSandbox!({
                        ...req,
                        workspace: null,
                        defaults: null,
                        folderSpecs: specs,
                    });
                    if (!holderRetain.ok) return holderRetain;
                    const transientEntryPatterns = mergeTransientPatterns(...transientLists);
                    const revision = computeToolsSandboxWorkspaceRevision({ folders, asked: askedFolders(specs) });
                    let workspace: ToolsSandboxWorkspace;
                    try {
                        workspace = validateToolsSandboxWorkspace({
                            workspaceRef: holderRetain.workspaceRef,
                            revision,
                            folders,
                            workingDirectory,
                            ...(transientEntryPatterns ? { transientEntryPatterns } : {}),
                        });
                    } catch (error) {
                        if (typeof holder.releaseSandbox === "function") {
                            await holder.releaseSandbox({
                                sandboxId: req.sandboxId,
                                owner: req.owner,
                                workspaceRef: holderRetain.workspaceRef,
                                signal: req.signal,
                            }).catch(() => {});
                        }
                        throw error;
                    }
                    return { ok: true, workspaceRef: holderRetain.workspaceRef, workspace, folderSpecs: specs, ...(holderRetain.root ? { root: holderRetain.root } : {}) };
                }

                // Resolve and authorize all non-primary folders BEFORE retaining the primary
                // checkout so a missing or forbidden extra never leaks a primary hold.
                const extraResolved: Array<{ spec: WorkspaceSandboxFolderSpec; isDefault: boolean; folder: ToolsSandboxFolder; extraFolders: ToolsSandboxFolder[]; transientEntryPatterns?: readonly string[] }> = [];
                const keptSpecs: WorkspaceSandboxFolderSpec[] = [primary];
                const seenExtraNames = new Set<string>([primary.name]);
                const seenExtraSourceRefs = new Set<string>();
                for (const [spec, desc] of await describeSpecs(specs.slice(1), {
                    owner: req.owner,
                    providerId: req.providerId,
                    profileId: req.profileId,
                    profileRevision: req.profileRevision,
                    sandboxId: req.sandboxId,
                    sessionId: req.sandboxId,
                    rootSessionId: req.sandboxId,
                    signal: req.signal,
                })) {
                    const isDefault = defaultExtraNames.has(spec.name);
                    if (!desc.ok) return desc;
                    // The sandbox keeps the wish, and its next start after the folder is back has it.
                    if ("omitted" in desc) {
                        keptSpecs.push(spec);
                        continue;
                    }
                    // d8m1: apply name & default-extra sourceRef deduplication BEFORE passing folderSpecs to primaryProvider.retainForSandbox
                    if (seenExtraNames.has(desc.folder.name)) continue;
                    if (isDefault && seenExtraSourceRefs.has(desc.folder.sourceRef)) continue;
                    seenExtraNames.add(desc.folder.name);
                    seenExtraSourceRefs.add(desc.folder.sourceRef);
                    keptSpecs.push(spec);
                    extraResolved.push({
                        spec,
                        isDefault,
                        folder: desc.folder,
                        extraFolders: desc.extraFolders,
                        ...(desc.transientEntryPatterns ? { transientEntryPatterns: desc.transientEntryPatterns } : {}),
                    });
                }

                const primaryWorkspace: SessionWorkspace = {
                    schema: 1,
                    root: primary.root,
                    ...(primary.folder ? { folder: primary.folder } : {}),
                };
                const primaryRetain = await primaryProvider.retainForSandbox({
                    ...req,
                    workspace: primaryWorkspace,
                    defaults: null,
                    folderSpecs: keptSpecs,
                });
                if (!primaryRetain.ok) return primaryRetain;
                if (!primaryRetain.workspace || primaryRetain.workspace.folders.length === 0) {
                    if (typeof primaryProvider.releaseSandbox === "function") {
                        await primaryProvider.releaseSandbox({
                            sandboxId: req.sandboxId,
                            owner: req.owner,
                            workspaceRef: primaryRetain.workspaceRef,
                            signal: req.signal,
                        }).catch(() => {});
                    }
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `primary folder "${primary.name}" did not resolve on retain`, retryable: true };
                }

                const folders: ToolsSandboxFolder[] = [
                    {
                        ...primaryRetain.workspace.folders[0],
                        name: primary.name,
                        required: primary.required,
                    },
                    ...primaryRetain.workspace.folders.slice(1),
                ];
                const seenFolderNames = new Set(folders.map((f) => f.name));
                const seenSourceRefs = new Set(folders.map((f) => f.sourceRef));
                const twice = new Set<WorkspaceSandboxFolderSpec>();
                for (const item of extraResolved) {
                    if (seenFolderNames.has(item.folder.name) || (item.isDefault && seenSourceRefs.has(item.folder.sourceRef))) {
                        twice.add(item.spec);
                        continue;
                    }
                    seenFolderNames.add(item.folder.name);
                    seenSourceRefs.add(item.folder.sourceRef);
                    folders.push(item.folder);
                    for (const depFolder of item.extraFolders) {
                        if (!seenFolderNames.has(depFolder.name)) {
                            seenFolderNames.add(depFolder.name);
                            seenSourceRefs.add(depFolder.sourceRef);
                            folders.push(depFolder);
                        }
                    }
                }

                const finalSpecs = keptSpecs.filter((spec) => !twice.has(spec));

                const workingDirectory: ToolsSandboxDirectory | null = primaryRetain.workspace.workingDirectory
                    ? { folder: primary.name, relativePath: primaryRetain.workspace.workingDirectory.relativePath }
                    : { folder: primary.name, relativePath: "" };
                const transientEntryPatterns = mergeTransientPatterns(
                    primaryRetain.workspace.transientEntryPatterns,
                    ...extraResolved.map((e) => e.transientEntryPatterns),
                );
                const revision = computeToolsSandboxWorkspaceRevision({ folders, asked: askedFolders(finalSpecs) });
                let workspace: ToolsSandboxWorkspace;
                try {
                    workspace = validateToolsSandboxWorkspace({
                        workspaceRef: primaryRetain.workspaceRef,
                        revision,
                        folders,
                        workingDirectory,
                        ...(transientEntryPatterns ? { transientEntryPatterns } : {}),
                    });
                } catch (error) {
                    if (typeof primaryProvider.releaseSandbox === "function") {
                        await primaryProvider.releaseSandbox({
                            sandboxId: req.sandboxId,
                            owner: req.owner,
                            workspaceRef: primaryRetain.workspaceRef,
                            signal: req.signal,
                        }).catch(() => {});
                    }
                    throw error;
                }
                const keptNames = new Set(finalSpecs.map((spec) => spec.name));
                const projectedFolderSpecs = primaryRetain.folderSpecs
                    ? primaryRetain.folderSpecs.filter((spec) => spec.isWorking || keptNames.has(spec.name))
                    : finalSpecs;
                return { ok: true, workspaceRef: primaryRetain.workspaceRef, workspace, folderSpecs: projectedFolderSpecs, root: primaryRetain.root ?? primary.root };
            },
        } : {}),
        ...(showing.length > 0 ? {
            async foldersToShow(req: WorkspaceFoldersToShowRequest): Promise<WorkspaceFolderToShow[]> {
                return (await Promise.all(showing.map((provider) => provider.foldersToShow!(req)))).flat();
            },
        } : {}),
        ...(hasDescribe ? {
            async describeForSandbox(req: WorkspaceSandboxDescribeRequest): Promise<WorkspaceSandboxDescribeResult> {
                if (req.signal?.aborted) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "workspace describe was aborted", retryable: true };
                }
                const ownerErr = assertAuthorizedWorkspaceSandboxOwner(req.owner);
                if (ownerErr) return ownerErr;

                if (req.target.lifetime === "dedicated") {
                    const { specs, defaultExtraNames } = resolveSandboxFolderSpecsWithMeta(req.target.workspace, req.target.defaults);
                    if (specs.length === 0) return { ok: true, workspace: null, folderSpecs: [] };
                    const missing: WorkspaceSandboxFolderSpec[] = [];

                    const folders: ToolsSandboxFolder[] = [];
                    const describedSpecs: WorkspaceSandboxFolderSpec[] = [];
                    let allHaveFolderSpecs = true;
                    const seenFolderNames = new Set<string>();
                    const seenSourceRefs = new Set<string>();
                    const transientLists: Array<readonly string[] | undefined> = [];
                    let workingDirectory: ToolsSandboxDirectory | null = null;
                    let primaryWorkspaceRef: string | null = null;
                    const heldBy: Array<{ workspaceRef: string; root: string }> = [];

                    for (const [spec, desc] of await describeSpecs(specs, {
                        owner: req.owner,
                        providerId: req.providerId,
                        profileId: req.profileId,
                        profileRevision: req.profileRevision,
                        sandboxId: req.target.sandboxId,
                        sessionId: req.target.sessionId,
                        rootSessionId: req.target.rootSessionId,
                        signal: req.signal,
                    })) {
                        if (!desc.ok && spec.mayBeAway && !req.signal?.aborted && !isManagedHomeSubFolderRefusal(desc)) {
                            return { ok: true, workspace: null, folderSpecs: [], missing: specs, missingHome: { code: desc.code, message: desc.message } };
                        }
                        if (!desc.ok) return desc;
                        if ("omitted" in desc) {
                            missing.push(spec);
                            continue;
                        }
                        if (desc.transientEntryPatterns) transientLists.push(desc.transientEntryPatterns);
                        if (desc.held) heldBy.push({ workspaceRef: desc.workspaceRef, root: spec.root });
                        if (!primaryWorkspaceRef && spec.isWorking && desc.workspaceRef) {
                            primaryWorkspaceRef = desc.workspaceRef;
                        }
                        const isDefault = defaultExtraNames.has(spec.name);
                        if (!seenFolderNames.has(desc.folder.name) && !(isDefault && seenSourceRefs.has(desc.folder.sourceRef))) {
                            seenFolderNames.add(desc.folder.name);
                            seenSourceRefs.add(desc.folder.sourceRef);
                            folders.push(desc.folder);
                            if (desc.describedSpec) {
                                describedSpecs.push(desc.describedSpec);
                            } else {
                                allHaveFolderSpecs = false;
                            }
                        }
                        for (const depFolder of desc.extraFolders) {
                            if (!seenFolderNames.has(depFolder.name)) {
                                seenFolderNames.add(depFolder.name);
                                seenSourceRefs.add(depFolder.sourceRef);
                                folders.push(depFolder);
                            }
                        }
                        if (desc.workingDirectory && !workingDirectory) {
                            workingDirectory = desc.workingDirectory;
                        }
                    }

                    if (folders.length === 0) return { ok: true, workspace: null, folderSpecs: [] };
                    const transientEntryPatterns = mergeTransientPatterns(...transientLists);
                    // Below a clone. The home names the sandbox's own folder here, which is a part of the folder and never moves.
                    const start = workingDirectory?.relativePath, own = folders.find(({ name }) => name === workingDirectory?.folder)?.writableSubfolder;
                    const revision = computeToolsSandboxWorkspaceRevision({ folders, asked: askedFolders(specs), ...(start && start !== own ? { start } : {}) });
                    const refSeed = `${req.target.sandboxId}:${req.target.rootSessionId}:${folders.map((f) => `${f.name}=${f.sourceRef}`).join(",")}`;
                    const workspaceRef = primaryWorkspaceRef ?? `wsref-ded-${crypto.createHash("sha256").update(refSeed, "utf8").digest("hex").slice(0, 24)}`;
                    return {
                        ok: true,
                        workspace: validateToolsSandboxWorkspace({
                            workspaceRef,
                            revision,
                            folders,
                            workingDirectory,
                            ...(transientEntryPatterns ? { transientEntryPatterns } : {}),
                            heldBy,
                        }),
                        ...(allHaveFolderSpecs ? { folderSpecs: describedSpecs } : {}),
                        ...(missing.length > 0 ? { missing } : {}),
                    };
                }

                // Shared target: query ONLY durable retaining children (no process-local Map, no fallback).
                const retainingChildren = list.filter((p) => typeof p.retainForSandbox === "function" && typeof p.describeForSandbox === "function");
                let lastRefusal: WorkspaceSandboxDescribeResult | null = null;
                for (const provider of retainingChildren) {
                    const primaryRes = await provider.describeForSandbox!({
                        ...req,
                        target: {
                            lifetime: "shared",
                            sandboxId: req.target.sandboxId,
                            workspaceRef: req.target.workspaceRef,
                            ...(req.target.sessionId ? { sessionId: req.target.sessionId } : {}),
                        },
                    });
                    if (!primaryRes.ok) {
                        if (primaryRes.code === "WORKSPACE_FORBIDDEN" || primaryRes.code === "WORKSPACE_MISMATCH" || primaryRes.code === "WORKSPACE_UNAVAILABLE") {
                            return primaryRes;
                        }
                        lastRefusal = primaryRes;
                        continue;
                    }

                    const durableSpecs = primaryRes.folderSpecs;
                    // A sandboxed session takes no home sub-folder: check the
                    // retained folders before any of them is described.
                    if (req.purpose !== "release" && Array.isArray(durableSpecs) && durableSpecs.length > 0) {
                        const homeRefusal = await refuseManagedHomeSubFolder({ defaultFolders: combinedDefaultFolders },
                            { sessionId: req.target.sessionId ?? req.target.sandboxId, owner: req.owner }, durableSpecs);
                        if (homeRefusal) return homeRefusal;
                    }
                    if (Array.isArray(durableSpecs) && durableSpecs.length === 0) {
                        return { ok: true, workspace: null, folderSpecs: [] };
                    }
                    if (!primaryRes.workspace) {
                        if (Array.isArray(durableSpecs) && durableSpecs.length > 0) {
                            const folders: ToolsSandboxFolder[] = [];
                            const seenFolderNames = new Set<string>();
                            const transientLists: Array<readonly string[] | undefined> = [];
                            const missing: WorkspaceSandboxFolderSpec[] = [];
                            let workingDirectory: ToolsSandboxDirectory | null = null;
                            for (const [spec, desc] of await describeSpecs(durableSpecs, {
                                owner: req.owner,
                                providerId: req.providerId,
                                profileId: req.profileId,
                                profileRevision: req.profileRevision,
                                sandboxId: req.target.sandboxId,
                                sessionId: req.target.sessionId ?? req.target.sandboxId,
                                rootSessionId: req.target.sandboxId,
                                signal: req.signal,
                            })) {
                                if (!desc.ok && spec.mayBeAway && !req.signal?.aborted && !isManagedHomeSubFolderRefusal(desc)) {
                                    return { ok: true, workspace: null, folderSpecs: durableSpecs, missing: durableSpecs, missingHome: { code: desc.code, message: desc.message } };
                                }
                                if (!desc.ok) return desc;
                                if ("omitted" in desc) {
                                    missing.push(spec);
                                    continue;
                                }
                                if (desc.transientEntryPatterns) transientLists.push(desc.transientEntryPatterns);
                                if (!seenFolderNames.has(desc.folder.name)) {
                                    seenFolderNames.add(desc.folder.name);
                                    folders.push(desc.folder);
                                }
                                for (const depFolder of desc.extraFolders) {
                                    if (!seenFolderNames.has(depFolder.name)) {
                                        seenFolderNames.add(depFolder.name);
                                        folders.push(depFolder);
                                    }
                                }
                                if (desc.workingDirectory && !workingDirectory) {
                                    workingDirectory = desc.workingDirectory;
                                }
                            }
                            if (folders.length === 0) {
                                return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `retained sandbox "${req.target.sandboxId}" resolved no workspace folders`, retryable: true };
                            }
                            const allowedNames = new Set(folders.map((f) => f.name));
                            if (req.target.workingDirectory !== undefined) {
                                workingDirectory = startFolder(req.target.workingDirectory, allowedNames, missing, workingDirectory);
                            }
                            const transientEntryPatterns = mergeTransientPatterns(...transientLists);
                            const revision = computeToolsSandboxWorkspaceRevision({ folders, asked: askedFolders(durableSpecs) });
                            return {
                                ok: true,
                                workspace: validateToolsSandboxWorkspace({
                                    workspaceRef: req.target.workspaceRef,
                                    revision,
                                    folders,
                                    workingDirectory,
                                    ...(transientEntryPatterns ? { transientEntryPatterns } : {}),
                                }),
                                folderSpecs: durableSpecs,
                                ...(missing.length > 0 ? { missing } : {}),
                            };
                        }
                        return { ok: true, workspace: null, ...(Array.isArray(durableSpecs) ? { folderSpecs: durableSpecs } : {}) };
                    }
                    // When multiple providers are combined, a retaining child MUST return
                    // typed folderSpecs; refusing with WORKSPACE_UNSUPPORTED prevents silently
                    // dropping extra folders and returning a mismatched revision.
                    if (list.length > 1 && !Array.isArray(durableSpecs)) {
                        return {
                            ok: false,
                            code: "WORKSPACE_UNSUPPORTED",
                            message: `retaining provider for sandbox "${req.target.sandboxId}" did not return durable folderSpecs for multi-root composition`,
                            retryable: false,
                        };
                    }

                    const specs = Array.isArray(durableSpecs) && durableSpecs.length > 0 ? durableSpecs : null;
                    const primarySpec = specs ? specs[0] : null;
                    const primaryName = primarySpec?.name ?? primaryRes.workspace.folders[0].name;
                    const folders: ToolsSandboxFolder[] = [
                        {
                            ...primaryRes.workspace.folders[0],
                            name: primaryName,
                            required: primarySpec ? primarySpec.required : primaryRes.workspace.folders[0].required,
                        },
                        ...primaryRes.workspace.folders.slice(1),
                    ];
                    const seenFolderNames = new Set(folders.map((f) => f.name));
                    const seenSourceRefs = new Set(folders.map((f) => f.sourceRef));
                    const transientLists: Array<readonly string[] | undefined> = [primaryRes.workspace.transientEntryPatterns];
                    const missing: WorkspaceSandboxFolderSpec[] = [];

                    if (specs) {
                        for (const [spec, desc] of await describeSpecs(specs.slice(1), {
                            owner: req.owner,
                            providerId: req.providerId,
                            profileId: req.profileId,
                            profileRevision: req.profileRevision,
                            sandboxId: req.target.sandboxId,
                            sessionId: req.target.sessionId ?? req.target.sandboxId,
                            rootSessionId: req.target.sandboxId,
                            signal: req.signal,
                        })) {
                            if (!desc.ok) return desc;
                            if ("omitted" in desc) {
                                missing.push(spec);
                                continue;
                            }
                            // Away at the creation, so nobody could see that it is another folder under a second name.
                            if (!spec.required && seenSourceRefs.has(desc.folder.sourceRef)) continue;
                            if (desc.transientEntryPatterns) transientLists.push(desc.transientEntryPatterns);
                            if (!seenFolderNames.has(desc.folder.name)) {
                                seenFolderNames.add(desc.folder.name);
                                seenSourceRefs.add(desc.folder.sourceRef);
                                folders.push(desc.folder);
                            }
                            for (const depFolder of desc.extraFolders) {
                                if (!seenFolderNames.has(depFolder.name)) {
                                    seenFolderNames.add(depFolder.name);
                                    seenSourceRefs.add(depFolder.sourceRef);
                                    folders.push(depFolder);
                                }
                            }
                        }
                    }

                    const allowedNames = new Set(folders.map((f) => f.name));
                    let workingDirectory: ToolsSandboxDirectory | null = primaryRes.workspace.workingDirectory
                        ? { folder: primaryName, relativePath: primaryRes.workspace.workingDirectory.relativePath }
                        : { folder: primaryName, relativePath: "" };
                    if (req.target.workingDirectory !== undefined) {
                        workingDirectory = startFolder(req.target.workingDirectory, allowedNames, missing, workingDirectory);
                    }

                    const transientEntryPatterns = mergeTransientPatterns(...transientLists);
                    const revision = computeToolsSandboxWorkspaceRevision({ folders, ...(specs ? { asked: askedFolders(specs) } : {}) });
                    return {
                        ok: true,
                        workspace: validateToolsSandboxWorkspace({
                            workspaceRef: req.target.workspaceRef,
                            revision,
                            folders,
                            workingDirectory,
                            ...(transientEntryPatterns ? { transientEntryPatterns } : {}),
                        }),
                        ...(specs ? { folderSpecs: specs } : {}),
                        ...(missing.length > 0 ? { missing } : {}),
                    };
                }
                return lastRefusal ?? { ok: false, code: "WORKSPACE_NOT_FOUND", message: `retained sandbox "${req.target.sandboxId}" was not found`, retryable: false };
            },
        } : {}),
        ...(hasReleaseSandbox ? {
            async releaseSandbox(req: WorkspaceSandboxReleaseRequest): Promise<WorkspaceSandboxReleaseResult> {
                if (req.signal?.aborted) {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "workspace release was aborted", retryable: true };
                }
                const ownerErr = assertAuthorizedWorkspaceSandboxOwner(req.owner);
                if (ownerErr) return ownerErr;
                const holder = req.root ? await route(req.root) : null;
                if (req.root && typeof holder?.releaseSandbox !== "function") {
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: `root "${req.root}" is not served here`, retryable: true };
                }
                const targets = holder ? [holder] : list.filter((p) => typeof p.releaseSandbox === "function");
                if (targets.length === 0) {
                    return { ok: false, code: "WORKSPACE_UNSUPPORTED", message: "no child provider implements releaseSandbox", retryable: false };
                }
                let preserved = false;
                let preservation: Readonly<Record<string, unknown>> | undefined;
                for (const provider of targets) {
                    const res = await provider.releaseSandbox!(req);
                    if (!res.ok) return res;
                    if (res.preserved === true) {
                        preserved = true;
                        if (res.preservation) preservation = res.preservation;
                    }
                }
                return {
                    ok: true,
                    ...(preserved ? { preserved: true } : {}),
                    ...(preservation ? { preservation } : {}),
                };
            },
        } : {}),
    };
}

/** The sandbox that default folders are asked for: a profile with the snapshot it was saved with. */
export function workspaceDefaultsTarget(profile: {
    providerId?: string | null; profileId?: string | null; profileRevision?: string | null; profileSnapshot?: { sandboxOs?: "linux" | "windows" } | null;
}): NonNullable<WorkspaceDefaultsContext["target"]> {
    return {
        providerId: profile.providerId ?? "", profileId: profile.profileId ?? "", profileRevision: profile.profileRevision ?? "",
        sandboxOs: profile.profileSnapshot?.sandboxOs ?? "linux",
    };
}

/** How long PilotSwarm waits for a provider's defaultFolders. */
export const DEFAULT_FOLDERS_TIMEOUT_MS = 5_000;

/**
 * The provider's default folders for one session (section 4.11), within a
 * deadline. A provider without the hook, one that throws, or one that is too
 * slow gives no defaults: the session runs as it would without them.
 */
export async function resolveWorkspaceDefaults(
    provider: WorkspaceProvider | null | undefined,
    ctx: WorkspaceDefaultsContext,
    opts: { timeoutMs?: number; onError?: (message: string, error?: any) => void } = {},
): Promise<WorkspaceDefaults | null> {
    if (!provider?.defaultFolders) return null;
    const timedOut: unique symbol = Symbol("timeout");
    try {
        const result = await withDeadline<WorkspaceDefaults | null | typeof timedOut>(
            Promise.resolve().then(() => provider.defaultFolders!(ctx)),
            opts.timeoutMs ?? DEFAULT_FOLDERS_TIMEOUT_MS,
            () => timedOut,
        );
        if (result === timedOut) {
            opts.onError?.(`defaultFolders gave no answer within ${opts.timeoutMs ?? DEFAULT_FOLDERS_TIMEOUT_MS} ms`);
            return null;
        }
        return result && typeof result === "object" ? result : null;
    } catch (error: any) {
        opts.onError?.(`defaultFolders failed: ${error?.message ?? error}`, error);
        return null;
    }
}

/** Section 4.11: a stored session.workspace_defaults payload, checked; null when it names nothing. */
export function readDefaultsRecord(data: unknown): import("./types.js").WorkspaceDefaultsRecord | null {
    const value = data as any;
    if (!value || typeof value !== "object") return null;
    const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const working = value.workingFolder && typeof value.workingFolder === "object" && text(value.workingFolder.root)
        ? { ...(text(value.workingFolder.name) ? { name: text(value.workingFolder.name) as string } : {}),
            root: value.workingFolder.root as string, ...(text(value.workingFolder.folder) ? { folder: value.workingFolder.folder as string } : {}),
            ...(value.workingFolder.required === false ? { required: false as const }
                : value.workingFolder.required === true ? { required: true as const } : {}) }
        : null;
    const extra = (Array.isArray(value.extra) ? value.extra : []).flatMap((one: any) => (one && text(one.name) && text(one.root) ? [{
        name: one.name as string,
        root: one.root as string,
        ...(text(one.folder) ? { folder: one.folder as string } : {}),
        ...(one.home === true ? { home: true as const } : {}),
        ...(one.required === false ? { required: false as const }
            : one.required === true ? { required: true as const } : {}),
    }] : []));
    const skipped = (Array.isArray(value.skipped) ? value.skipped : []).flatMap((one: any) => (one && text(one.name) && text(one.reason)
        ? [{ name: one.name as string, reason: one.reason as string }]
        : []));
    if (!working && extra.length === 0 && skipped.length === 0) return null;
    return { workingFolder: working, extra, ...(skipped.length > 0 ? { skipped } : {}) };
}

/** The provider's resolved defaults, before overlap with a session record. */
export function capturedWorkspaceDefaultsRecord(defaults: import("./types.js").WorkspaceDefaults | null | undefined)
    : import("./types.js").WorkspaceDefaultsRecord | null {
    if (!defaults) return null;
    const home = defaults.home ? checkDefaultFolder(defaults.home.name, defaults.home) : null;
    const extras = Object.entries(defaults.extra ?? {}).flatMap(([name, folder]) => {
        const checked = checkDefaultFolder(name, folder);
        return checked.ok ? [{ name, root: checked.folder.root, ...(checked.folder.folder ? { folder: checked.folder.folder } : {}),
            ...(checked.folder.required === true ? { required: true as const } : {}) }] : [];
    });
    const workingFolder = home?.ok ? {
        name: home.name, root: home.folder.root, ...(home.folder.folder ? { folder: home.folder.folder } : {}),
        ...(home.folder.required === true ? { required: true as const } : {}),
    } : null;
    return workingFolder || extras.length > 0 ? { workingFolder, extra: extras } : null;
}

/**
 * The default folders of a sandboxed session. An answer without any folder is kept as an answer, apart from `undefined`,
 * "nobody asked yet". A required folder that cannot be used refuses the session: it never runs without it.
 */
export function sandboxDefaultsRecord(defaults: import("./types.js").WorkspaceDefaults | null): import("./types.js").WorkspaceDefaultsRecord {
    for (const [name, folder] of [...(defaults?.home ? [[defaults.home.name, defaults.home] as const] : []), ...Object.entries(defaults?.extra ?? {})]) {
        const checked = checkDefaultFolder(name, folder);
        if (checked.ok || (folder as { required?: unknown } | null)?.required !== true) continue;
        throw new ToolsSandboxError({
            code: "WORKSPACE_UNAVAILABLE", retryable: false,
            message: `The required default folder "${String(name)}" cannot be used: ${checked.message}. Ask an administrator to correct it.`,
        });
    }
    return capturedWorkspaceDefaultsRecord(defaults) ?? { workingFolder: null, extra: [] };
}

/** Whether these defaults are known and name no folder: `null` turns the default folders off. `undefined`: nobody asked yet. */
export function namesNoDefaultFolder(record: import("./types.js").WorkspaceDefaultsRecord | null | undefined): boolean {
    return record !== undefined && !hasSandboxFolders(null, record);
}

/** The default folders actually attached for this turn, as a replayable Start snapshot. */
export function workflowWorkspaceDefaultsSnapshot(attach: import("./types.js").ManagedSessionConfig["workspaceAttach"] | undefined)
    : import("./types.js").WorkspaceDefaultsRecord | null {
    if (!attach) return null;
    if (attach.capturedDefaults) return structuredClone(attach.capturedDefaults);
    const relative = path.relative(attach.rootPath, attach.path).split(path.sep).join("/");
    const workingFolder = attach.homeIsWorkingFolder ? {
        root: attach.root,
        ...(relative && relative !== "." ? { folder: relative } : {}),
        ...(attach.homeRequired === true ? { required: true as const } : {}),
    } : null;
    const extra = (attach.defaultExtras ?? []).flatMap(name => {
        const folder = attach.extras?.find(one => one.name === name);
        if (!folder) return [];
        return [{
            name,
            root: folder.root,
            ...(folder.folder ? { folder: folder.folder } : {}),
            ...(attach.defaultHomeExtra === name || attach.home?.name === name ? { home: true as const } : {}),
            ...(folder.required === true ? { required: true as const } : {}),
        }];
    });
    return workingFolder || extra.length > 0 ? { workingFolder, extra } : null;
}

/** One immutable Workflow workspace selection, copied so later edits cannot change it. */
export function workflowWorkspaceSnapshot(
    workspace: SessionWorkspace | null | undefined,
    defaults: import("./types.js").WorkspaceDefaultsRecord | null | undefined,
    workingDirectory?: string,
): WorkflowWorkspace {
    return {
        workspace: workspace ? structuredClone(workspace) : null,
        defaults: defaults ? structuredClone(defaults) : null,
        ...(!workspace && workingDirectory ? { workingDirectory } : {}),
    };
}

/** Apply one spawn workspace argument to a copied session config. Omitted inherits; null restores defaults; "none" pins clearing. */
export function applySessionWorkspaceSelection<T extends {
    workspace?: SessionWorkspace; workspaceDefaults?: WorkspaceDefaultsRecord | null; workingDirectory?: string;
}>(source: T, selection: import("./types.js").SessionWorkspaceSelection | undefined, preserveDefaults = false): T {
    const config = { ...source };
    if (selection === undefined) return config;
    delete config.workspace;
    delete config.workingDirectory;
    if (selection === "none") config.workspaceDefaults = null;
    else {
        if (!preserveDefaults) delete config.workspaceDefaults;
        if (selection !== null) config.workspace = structuredClone(selection);
    }
    return config;
}

/** Read the selection a new Workflow stored. Null is a legacy Workflow, which keeps its old behavior. */
export function readWorkflowWorkspace(creation: unknown): WorkflowWorkspace | null {
    if (!creation || typeof creation !== "object") return null;
    const raw = (creation as Record<string, unknown>).workflowWorkspace;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const value = raw as Record<string, unknown>;
    let workspace: SessionWorkspace | null;
    if (value.workspace === null) workspace = null;
    else if (value.workspace && typeof value.workspace === "object") {
        const checked = validateWorkspaceText(value.workspace);
        if (!checked.ok) return null;
        workspace = checked.workspace;
    } else return null;
    let defaults: import("./types.js").WorkspaceDefaultsRecord | null;
    if (value.defaults === null) defaults = null;
    else {
        defaults = readDefaultsRecord(value.defaults);
        if (!defaults && value.defaults !== null) return null;
    }
    const workingDirectory = !workspace && typeof value.workingDirectory === "string" && value.workingDirectory
        ? value.workingDirectory : undefined;
    return { workspace, defaults, ...(workingDirectory ? { workingDirectory } : {}) };
}

/** Section 4.11: two defaults records name the same folders and skip the same ones (key order and list order do not matter). */
export function sameDefaultsRecord(
    a: import("./types.js").WorkspaceDefaultsRecord | null,
    b: import("./types.js").WorkspaceDefaultsRecord | null,
): boolean {
    const byName = (x: unknown[], y: unknown[]) => String(x[0]).localeCompare(String(y[0])) || String(x[1]).localeCompare(String(y[1]));
    const canon = (r: import("./types.js").WorkspaceDefaultsRecord | null) => (r ? JSON.stringify([
        r.workingFolder ? [r.workingFolder.name ?? "home", r.workingFolder.root, r.workingFolder.folder ?? "", r.workingFolder.required === true] : null,
        r.extra.map((one) => [one.name, one.root, one.folder ?? "", one.home === true, one.required === true]).sort(byName),
        (r.skipped ?? []).map((one) => [one.name, one.reason]).sort(byName),
    ]) : "null");
    return canon(a) === canon(b);
}

/**
 * The folders of a session's record that a turn opened, as one comparable
 * value: the revision, the working folder's path and the extra folders'
 * paths (session.workspace_opened; the order of extra folders does not
 * matter). A stored event gives the same value as the turn that wrote it.
 */
export function workspaceOpenedKey(revision: unknown, path: unknown, extraPaths: unknown): string {
    const extras = extraPaths && typeof extraPaths === "object"
        ? Object.entries(extraPaths as Record<string, unknown>)
            .filter(([, value]) => typeof value === "string")
            .sort(([x], [y]) => x.localeCompare(y))
        : [];
    return JSON.stringify([Number(revision) || 0, typeof path === "string" ? path : null, extras]);
}

/**
 * The release reason a provider sees, from the trigger PilotSwarm records in
 * session.workspace_released. The triggers are internal; the reasons are the
 * documented WorkspaceReleaseReason values. Every affinity release (the hold
 * window, a long wait or cron, an error retry, a lossy handoff, repeated
 * attach failures) is "moved": the session stays open.
 */
export function workspaceReleaseReason(trigger: string): WorkspaceReleaseReason {
    switch (trigger) {
        case "destroy": return "ended";
        case "workspace_changed": return "changed";
        case "eviction": return "evicted";
        case "worker_shutdown": return "shutdown";
        case "spawn_check": return "spawn_check";
        case "set_check": return "set_check";
        default: return "moved";
    }
}

export const DEFAULT_SPAWN_RELEASE_TIMEOUT_MS = 10_000;

/**
 * The quick check spawn_agent runs on the parent's worker before it creates a
 * child with a workspace record: roots, attach and path check, for the child,
 * of the working folder and every extra folder. Each attach is then
 * released, so the provider keeps no lease entry for a worker the child may
 * never run on. The child's first turn attaches for real.
 */
export async function checkWorkspaceForSpawn(
    provider: WorkspaceProvider | null | undefined,
    req: WorkspaceAttachRequest,
    opts: { attachTimeoutMs?: number; checkTimeoutMs?: number; releaseTimeoutMs?: number } = {},
): Promise<WorkspacePreparation> {
    const sent: WorkspaceAttachRequest[] = [];
    const onAttach = (request: WorkspaceAttachRequest) => { sent.push(request); };
    const checkReq: WorkspaceAttachRequest = { ...req, purpose: "check" };
    let result: WorkspacePreparation = await prepareWorkspace(provider, checkReq, { ...opts, onAttach });
    if (result.ok && req.workspace?.extra && Object.keys(req.workspace.extra).length > 0) {
        const extras = await prepareWorkspaceExtras(provider, checkReq, { ...opts, onAttach });
        const bad = extras.find((extra) => !extra.ok);
        if (bad && !bad.ok) result = failure(bad.code, `extra folder "${bad.name}": ${bad.message}`, bad.retryAfterMs);
    }
    if (sent.length > 0 && provider?.release) {
        await Promise.all(sent.map((request) => withDeadline<void>(
            Promise.resolve().then(() => provider.release!({ ...request, reason: "spawn_check" })).then(() => undefined, () => undefined),
            opts.releaseTimeoutMs ?? DEFAULT_SPAWN_RELEASE_TIMEOUT_MS,
            () => undefined,
        )));
    }
    return result;
}
