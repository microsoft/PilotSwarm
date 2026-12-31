/**
 * Pure leaf helpers for applying and normalizing deployment default folders
 * (section 4.11) without introducing a value-import cycle between
 * `workspace.ts` and `tools-sandbox-workspace.ts`.
 */
import type {
    SessionWorkspace,
    SessionWorkspaceExtra,
    WorkspaceDefaults,
    WorkspaceDefaultsRecord,
} from "./types.js";
import { checkDefaultFolder, foldersOverlap } from "./workspace-check.js";

/** A session's record with the deployment's default folders applied (section 4.11). */
export interface WorkspaceWithDefaults {
    /** What this turn attaches. Null: no working folder at all (the worker's own folder is used). */
    workspace: SessionWorkspace | null;
    /** The extra folders that came from the defaults, not from the record. */
    defaultNames: string[];
    /** The default home folder's name when it was added as an extra folder. */
    homeExtra?: string;
    /** The working folder is the default home folder: the record had none, or named the same folder. */
    homeIsWorkingFolder: boolean;
    /** The default home folder's requirement when it is the working folder. */
    homeRequired?: boolean;
    /** Defaults left out, and why. */
    skipped: Array<{ name: string; reason: string }>;
}

/**
 * Apply a provider's default folders to a session's record. Nothing here is
 * saved; the record keeps only what the session, its creator or its agent
 * set.
 */
export function applyWorkspaceDefaults(
    stored: SessionWorkspace | null | undefined,
    defaults: WorkspaceDefaults | null | undefined,
): WorkspaceWithDefaults {
    const skipped: Array<{ name: string; reason: string }> = [];
    const base: WorkspaceWithDefaults = { workspace: stored ?? null, defaultNames: [], homeIsWorkingFolder: false, skipped };
    if (!defaults) return base;
    let home: { name: string; folder: SessionWorkspaceExtra } | null = null;
    if (defaults.home) {
        const checked = checkDefaultFolder(defaults.home.name, defaults.home);
        if (checked.ok) home = checked;
        else skipped.push({ name: String(defaults.home.name ?? "home"), reason: checked.message });
    }
    const extras: Array<{ name: string; folder: SessionWorkspaceExtra }> = [];
    for (const [name, value] of Object.entries(defaults.extra ?? {})) {
        const checked = checkDefaultFolder(name, value);
        if (checked.ok) extras.push(checked);
        else skipped.push({ name, reason: checked.message });
    }

    let working: SessionWorkspace;
    let homeIsWorkingFolder = false;
    if (stored) {
        working = stored;
        if (home && home.folder.root === stored.root && (home.folder.folder ?? "") === (stored.folder ?? "")) {
            homeIsWorkingFolder = true;
        }
    } else if (home) {
        working = { schema: 1, root: home.folder.root, ...(home.folder.folder ? { folder: home.folder.folder } : {}) };
        homeIsWorkingFolder = true;
    } else {
        for (const extra of extras) skipped.push({ name: extra.name, reason: "the session has no working folder" });
        return { ...base, skipped };
    }

    const extra: Record<string, SessionWorkspaceExtra> = { ...(stored?.extra ?? {}) };
    const taken: Array<{ name: string; root: string; folder?: string }> = [
        { name: "the working folder", root: working.root, ...(working.folder ? { folder: working.folder } : {}) },
        ...Object.entries(extra).map(([name, value]) => ({ name: `extra folder "${name}"`, root: value.root, ...(value.folder ? { folder: value.folder } : {}) })),
    ];
    const defaultNames: string[] = [];
    let homeExtra: string | undefined;
    const add = (candidate: { name: string; folder: SessionWorkspaceExtra }, isHome: boolean) => {
        if (Object.prototype.hasOwnProperty.call(extra, candidate.name)) {
            skipped.push({ name: candidate.name, reason: "the session's record uses this name" });
            return;
        }
        const clash = taken.find((folder) => foldersOverlap(candidate.folder, folder));
        if (clash) {
            skipped.push({ name: candidate.name, reason: `it overlaps ${clash.name}` });
            return;
        }
        extra[candidate.name] = candidate.folder;
        taken.push({ name: `extra folder "${candidate.name}"`, root: candidate.folder.root, ...(candidate.folder.folder ? { folder: candidate.folder.folder } : {}) });
        defaultNames.push(candidate.name);
        if (isHome) homeExtra = candidate.name;
    };
    if (home && !homeIsWorkingFolder) add(home, true);
    for (const candidate of extras) add(candidate, false);
    const workspace: SessionWorkspace = {
        schema: 1,
        root: working.root,
        ...(working.folder ? { folder: working.folder } : {}),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
    };
    return {
        workspace,
        defaultNames,
        ...(homeExtra ? { homeExtra } : {}),
        homeIsWorkingFolder,
        ...(homeIsWorkingFolder && home ? { homeRequired: home.folder.required === true } : {}),
        skipped,
    };
}

/**
 * Section 4.11: the defaults a turn used, for the session.workspace_defaults event.
 */
export function defaultsRecordOf(
    applied: WorkspaceWithDefaults,
    recordHasWorkingFolder: boolean,
): WorkspaceDefaultsRecord | null {
    const workspace = applied.workspace;
    if (!workspace) return null;
    const workingFolder = applied.homeIsWorkingFolder && !recordHasWorkingFolder
        ? {
            root: workspace.root,
            ...(workspace.folder ? { folder: workspace.folder } : {}),
            ...(applied.homeRequired === true ? { required: true as const } : {}),
        }
        : null;
    const extra = applied.defaultNames.flatMap((name) => {
        const folder = workspace.extra?.[name];
        return folder ? [{
            name,
            root: folder.root,
            ...(folder.folder ? { folder: folder.folder } : {}),
            ...(name === applied.homeExtra ? { home: true as const } : {}),
            ...(folder.required === true ? { required: true as const } : {}),
        }] : [];
    });
    const skipped = applied.skipped.map((skip) => ({ name: skip.name, reason: skip.reason }));
    if (!workingFolder && extra.length === 0 && skipped.length === 0) return null;
    return { workingFolder, extra, ...(skipped.length > 0 ? { skipped } : {}) };
}

/** Turn a stored Workflow defaults snapshot into the provider-default shape used by every turn. */
export function workflowWorkspaceDefaults(record: WorkspaceDefaultsRecord | null | undefined): WorkspaceDefaults | null {
    if (!record) return null;
    const home = record.workingFolder
        ? {
            name: record.workingFolder.name ?? record.extra.find((one) => one.home === true)?.name ?? "home",
            root: record.workingFolder.root,
            ...(record.workingFolder.folder ? { folder: record.workingFolder.folder } : {}),
            required: record.workingFolder.required === true,
        }
        : record.extra.find((one) => one.home === true);
    const extra = Object.fromEntries(record.extra.filter((one) => one.home !== true || record.workingFolder !== null).map((one) => [one.name, {
        root: one.root,
        ...(one.folder ? { folder: one.folder } : {}),
        required: one.required === true,
    }]));
    return {
        ...(home ? {
            home: {
                name: home.name,
                root: home.root,
                ...(home.folder ? { folder: home.folder } : {}),
                required: home.required === true,
            },
        } : {}),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
    };
}

/**
 * d8m2 + d8m3 + d10m2: Normalize a WorkspaceDefaultsRecord against a session workspace through
 * the single applyWorkspaceDefaults decision while preserving any configured working-folder name.
 */
export function normalizeSandboxDefaultsRecord(
    workspace: SessionWorkspace | null | undefined,
    defaults: WorkspaceDefaultsRecord | null | undefined,
): WorkspaceDefaultsRecord | null {
    if (!defaults) return null;
    const applied = applyWorkspaceDefaults(workspace ?? null, workflowWorkspaceDefaults(defaults));
    const rec = defaultsRecordOf(applied, Boolean(workspace));
    if (!rec) return null;
    if (!workspace && rec.workingFolder && defaults.workingFolder?.name) {
        return { ...rec, workingFolder: { ...rec.workingFolder, name: defaults.workingFolder.name } };
    }
    return rec;
}

/**
 * Whether a session has folders in its sandbox: one of its own, or a default home. Default extra folders alone are none, because
 * an extra folder needs a working folder. Such a session starts in an empty folder of its sandbox.
 */
export function hasSandboxFolders(
    workspace: SessionWorkspace | null | undefined,
    defaults: WorkspaceDefaultsRecord | null | undefined,
): boolean {
    return Boolean(workspace ?? normalizeSandboxDefaultsRecord(null, defaults)?.workingFolder);
}
