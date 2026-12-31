/**
 * Session workspace files for the people who own the session: list, read,
 * write, make folders, move, delete and zip, inside the folders of one
 * session, on this process's own mount of the workspace roots (the portal's
 * Workspace pane).
 *
 * Rules:
 * - Paths are relative to one of the session's folders and must stay inside
 *   it, symlinks included.
 * - Every file call runs in a child process with a deadline, so a hung mount
 *   cannot hang the caller (the same rule as a workspace provider's).
 * - Files inside `.git`, and a root's `.pilotswarm-export` marker, are read-only.
 * - Files larger than `maxBytes` are not read or written; a folder zip is
 *   limited to `maxBytes` of files in all.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import type { SessionWorkspace, SessionWorkspaceView } from "./types.js";

export const DEFAULT_WORKSPACE_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_WORKSPACE_FILE_TIMEOUT_MS = 30_000;
/** A file call in a sandbox folder waits and runs no longer than this, whatever the deployment sets: the lock of its process counts on it (cms.ts). */
export const SANDBOX_FILE_CALL_LIMITS = Object.freeze({ timeoutMs: 30_000, queueWaitMs: 10_000 });
export const MAX_WORKSPACE_DIR_ENTRIES = 5_000;
/**
 * How many file calls run at once in this process, per kind. A call that
 * carries a whole file (read, write, zip, move) holds it several times over
 * while it runs: bytes, base64 and JSON, in the child and here. So only a
 * few of those run together; lighter calls have their own lane.
 */
const FILE_CALL_LANES = {
    whole: { max: 2, running: 0, waiting: [] as Array<() => void> },
    light: { max: 6, running: 0, waiting: [] as Array<() => void> },
    /** A look into a sandbox that carries no whole file. Its own lane, so that a slow sandbox does not hold the folders of all people. */
    sandbox: { max: 6, running: 0, waiting: [] as Array<() => void> },
};
export const SANDBOX_LOOK_OP = "sandbox-look";
const WHOLE_FILE_OPS = new Set(["read", "write", "zip", "move"]);
/** How long a call waits for its turn before it fails busy: a hung mount must not hold everyone's calls. */
export const DEFAULT_FILE_CALL_WAIT_MS = 10_000;

/** Where this process can reach the workspace roots, and the limits. */
export interface WorkspaceFilesConfig {
    /** The roots this process serves, by the same names the workers' provider uses. */
    roots: Array<{ name: string; path: string }>;
    /** The largest file, and the largest folder zip (its files in all), in bytes. Default 20 MB. */
    maxBytes?: number;
    /** The deadline for one file call. Default 30 s. */
    timeoutMs?: number;
    /** How long a call waits for its turn before it fails busy. Default 10 s. */
    queueWaitMs?: number;
    /**
     * Refuse a root without its `.pilotswarm-export` marker (an unmounted
     * share looks like an empty local folder). Default true.
     */
    requireMarker?: boolean;
    /** The most entries one folder listing returns. Default 5,000. */
    maxEntries?: number;
}

export const WORKSPACE_FILE_ERROR_CODES = {
    DISABLED: "WORKSPACE_FILES_DISABLED",
    FOLDER_UNKNOWN: "WORKSPACE_FILES_FOLDER_UNKNOWN",
    NOT_OPENED: "WORKSPACE_FILES_NOT_OPENED",
    ROOT_UNAVAILABLE: "WORKSPACE_FILES_ROOT_UNAVAILABLE",
    PATH_INVALID: "WORKSPACE_FILES_PATH_INVALID",
    OUTSIDE: "WORKSPACE_FILES_OUTSIDE",
    NOT_FOUND: "WORKSPACE_FILES_NOT_FOUND",
    EXISTS: "WORKSPACE_FILES_EXISTS",
    CONFLICT: "WORKSPACE_FILES_CONFLICT",
    READ_ONLY: "WORKSPACE_FILES_READ_ONLY",
    TOO_LARGE: "WORKSPACE_FILES_TOO_LARGE",
    NOT_A_FILE: "WORKSPACE_FILES_NOT_A_FILE",
    NOT_A_FOLDER: "WORKSPACE_FILES_NOT_A_FOLDER",
    NOT_EMPTY: "WORKSPACE_FILES_NOT_EMPTY",
    TIMEOUT: "WORKSPACE_FILES_TIMEOUT",
    BUSY: "WORKSPACE_FILES_BUSY",
    IO: "WORKSPACE_FILES_IO",
    /** The folder is in a sandbox that does not run now. Looking does not start it. */
    ASLEEP: "WORKSPACE_FILES_ASLEEP",
} as const;

const C = WORKSPACE_FILE_ERROR_CODES;

/** The HTTP status for a workspace file error code. */
export function workspaceFileErrorStatus(code: string): number {
    switch (code) {
        case C.NOT_FOUND:
        case C.FOLDER_UNKNOWN:
            return 404;
        case C.CONFLICT:
        case C.EXISTS:
        case C.NOT_EMPTY:
        case C.NOT_OPENED:
        case C.ASLEEP:
            return 409;
        case C.READ_ONLY:
            return 403;
        case C.TOO_LARGE:
            return 413;
        case C.TIMEOUT:
            return 504;
        case C.BUSY:
        case C.DISABLED:
        case C.ROOT_UNAVAILABLE:
            return 503;
        case C.IO:
            return 500;
        default:
            return 400;
    }
}

/** An error with the workspace file `code` and its HTTP `status`. */
export function workspaceFileError(code: string, message: string, extra: Record<string, unknown> = {}): Error {
    // A 5xx with a fixed message the caller should see (the Web API hides
    // other 5xx messages). Not IO: its message can hold a path on the server.
    const expose = code === C.TIMEOUT || code === C.BUSY || code === C.DISABLED || code === C.ROOT_UNAVAILABLE;
    return Object.assign(new Error(message), { code, status: workspaceFileErrorStatus(code), ...(expose ? { expose: true } : {}) }, extra);
}
const fileError = workspaceFileError;

/** One call on a session's workspace files. Paths are relative to the folder. */
export type WorkspaceFileCall =
    | { op: "list" | "stat" | "read" | "mkdir"; folder: string; path?: string }
    | { op: "zip"; folder: string; path?: string; paths?: string[] }
    | { op: "find"; folder: string; path?: string; query: string }
    | { op: "write"; folder: string; path: string; contentBase64: string; ifMatch?: string | null; createParents?: boolean }
    | { op: "delete"; folder: string; path: string; recursive?: boolean }
    | { op: "move"; folder: string; path: string; toFolder?: string; toPath: string };

export const WORKSPACE_FILE_OPS = ["list", "stat", "read", "zip", "find", "mkdir", "write", "delete", "move"] as const;

// ─── Telling the agent what the owner changed ─────────────────────────

/** A change the session's owner made through a file call (list, stat, read and zip change nothing). */
export interface WorkspaceFileChange {
    /** "run": a canvas app ran one of its declared commands (it may have changed files). "git": the Workspace tab moved the repository. */
    op: "write" | "mkdir" | "move" | "delete" | "run" | "git";
    /** The folder's name, as the pane shows it ("home", "shared", the repo's name). */
    folder: string;
    path: string;
    /** write: the file did not exist before. */
    created?: boolean;
    toFolder?: string;
    toPath?: string;
    /** run: the command's name in the canvas app's manifest. */
    command?: string;
    /** git: what the tab did in the repository (`path` is the repository's folder). */
    git?: { action: "checkout" | "restore"; to?: string; from?: string; detached?: boolean; stashed?: boolean };
    /** In a sandboxed session: the same in the event from before the change and in the one from after it. */
    changeId?: string;
    /** The save was refused, and changed nothing. It takes back the event from before it. */
    unchanged?: true;
}

/** Recorded by the file calls that change something. */
export const WORKSPACE_FILES_CHANGED_EVENT = "session.workspace_files_changed";
/**
 * Recorded right before a save changes a file of a sandboxed session. The save can take longer than its request, and its process can
 * die, so nothing that comes after the change is sure to be recorded.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla LookAtLock (note-first)
export const WORKSPACE_FILES_CHANGING_EVENT = "session.workspace_files_changing";
/** Recorded by the turn that told the agent: the changes up to `throughSeq` are noted. */
export const WORKSPACE_FILES_NOTED_EVENT = "session.workspace_files_noted";

/**
 * Which owner changes (session.workspace_files_changed) a turn tells the
 * model, from those events and the notes already recorded, in seq order:
 * those after the last note; or, for another attempt at the turn that
 * wrote the last note, that note's changes again (a retry must say the
 * same thing; later changes wait for the next turn). A change that began
 * is told too, unless its end is among them.
 */
export function workspaceFileChangesToTell(
    events: Array<{ seq: number | string; eventType: string; data?: any }>,
    turnIndex: number,
): { changed: Array<{ seq: number | string; eventType: string; data?: any }>; from: number; again: boolean } {
    const noted = events.filter((event) => event.eventType === WORKSPACE_FILES_NOTED_EVENT);
    const last = noted[noted.length - 1];
    const again = Boolean(last) && Number(last!.data?.turnIndex) === turnIndex;
    const from = again ? Number(last!.data?.fromSeq) : Number(last?.data?.throughSeq ?? 0) + 1;
    const through = again ? Number(last!.data?.throughSeq) : Number.MAX_SAFE_INTEGER;
    const told = events.filter((event) => Number(event.seq) >= from && Number(event.seq) <= through);
    const ended = new Set(told.filter((event) => event.eventType === WORKSPACE_FILES_CHANGED_EVENT || event.data?.unchanged).map((event) => event.data?.changeId));
    const changed = told.filter((event) => event.eventType === WORKSPACE_FILES_CHANGED_EVENT
        || (event.eventType === WORKSPACE_FILES_CHANGING_EVENT && !ended.has(event.data?.changeId)));
    return { changed, from, again };
}
const MAX_NOTED_CHANGES = 20;
const EVENTS_IN_ONE_READ = 200;
const MAX_READS = 50;

/**
 * All events that `workspaceFileChangesToTell` needs, oldest first: back to the last note, or to the start of the note that is told
 * again. One canvas can save many times between two turns. `older`: there are more than this reads.
 */
export async function readWorkspaceFileChanges(
    readBefore: (seq: number, limit: number) => Promise<Array<{ seq: number | string; eventType: string; data?: any }>>, turnIndex: number,
): Promise<{ events: Array<{ seq: number | string; eventType: string; data?: any }>; older: boolean }> {
    const events: Array<{ seq: number | string; eventType: string; data?: any }> = [];
    for (let reads = 0; reads < MAX_READS; reads += 1) {
        const page = [...await readBefore(events.length > 0 ? Number(events[0].seq) : Number.MAX_SAFE_INTEGER, EVENTS_IN_ONE_READ)].sort((a, b) => Number(a.seq) - Number(b.seq));
        events.unshift(...page);
        if (page.length < EVENTS_IN_ONE_READ) return { events, older: false };
        const { from } = workspaceFileChangesToTell(events, turnIndex);
        if (from > 1 && Number(events[0].seq) <= from) return { events, older: false };
    }
    return { events, older: true };
}

/**
 * The line the agent gets at its next turn about files its session's owner
 * changed in the portal since it last looked. Repeated saves of one file
 * are one change. Null when there is nothing to tell.
 */
export function workspaceFileChangesNote(changes: Array<WorkspaceFileChange & { began?: boolean }>, older = false): string | null {
    const where = (folder: string | undefined, path: string | undefined) => (path ? `${folder || "?"}/${path}` : folder || "?");
    const phrases: string[] = [];
    for (const change of changes) {
        if (!change || typeof change !== "object") continue;
        const target = where(change.folder, change.path);
        const phrase = change.began ? `may have changed ${target}${change.op === "move" ? ` and ${where(change.toFolder ?? change.folder, change.toPath)}` : ""}, or may still change it`
            : change.op === "write" ? `${change.created ? "added" : "edited"} ${target}`
            : change.op === "mkdir" ? `made folder ${target}`
            : change.op === "move" ? `moved ${target} to ${where(change.toFolder ?? change.folder, change.toPath)}`
            : change.op === "delete" ? `deleted ${target}`
            : change.op === "run" ? `ran the canvas command "${change.command ?? "?"}" in ${target}`
            : change.op === "git" && change.git?.action === "checkout"
                ? `${change.git.detached ? `checked out commit ${change.git.to} in ${target} (detached HEAD; it was on ${change.git.from})` : `switched ${target} back to branch ${change.git.to}`}${change.git.stashed ? "; their uncommitted changes are stashed" : ""}`
            : change.op === "git" && change.git?.action === "restore" ? `put their stashed changes back in ${target}`
            : null;
        if (!phrase) continue;
        const index = phrases.indexOf(phrase);
        if (index >= 0) phrases.splice(index, 1);
        phrases.push(phrase);
    }
    if (phrases.length === 0) {
        return older ? "Since your last turn, the session's owner may have changed files in the portal. Read a file again before you rely on what you saw of it earlier." : null;
    }
    const shown = phrases.slice(-MAX_NOTED_CHANGES);
    const more = phrases.length - shown.length;
    return "Since your last turn, the session's owner changed files in the portal (the Workspace tab or a canvas app): "
        + `${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}${older ? "; and others before these" : ""}. `
        + "Read a file again before you rely on what you saw of it earlier.";
}

/** How a folder may be used: read-only or not, and the subfolder of a read-only folder that stays writable. */
export interface FolderAccess {
    readOnly?: boolean;
    writableSubfolder?: string;
}

/** The access part of a folder, for a view of it: only what is set. */
export function folderAccessOf(folder: FolderAccess | null | undefined): FolderAccess {
    if (folder?.readOnly !== true) return {};
    return { readOnly: true, ...(folder.writableSubfolder ? { writableSubfolder: folder.writableSubfolder } : {}) };
}

/** Whose change it is. Only the person has more rights than the sandbox, and only where the caller knows that it is the person. */
export type FolderChangeBy = "sandbox" | "person";

/**
 * Whether a path in a folder must not be changed. In a read-only folder with a writable subfolder, what is inside the
 * subfolder can change, and the person changes the rest of the folder too. The subfolder itself, which the sandbox has
 * mounted, cannot be renamed or deleted: `inside` asks about the place for a new entry.
 */
export function isReadOnlyPath(folder: FolderAccess, relativePath: string, what: "entry" | "inside" = "entry", by: FolderChangeBy = "sandbox"): boolean {
    if (folder.readOnly !== true) return false;
    if (!folder.writableSubfolder) return true;
    const parts = relativePath.split("/").filter((part) => part !== "" && part !== ".");
    if (parts.includes("..")) return true;
    if (by === "person") return what === "entry" && isFixedPath(folder, parts);
    const writable = folder.writableSubfolder.split("/");
    return !writable.every((part, index) => parts[index] === part) || (what === "entry" && parts.length === writable.length);
}

/** The writable subfolder and the folders above it: the sandbox has them mounted, so they keep their name and place. */
function isFixedPath(folder: FolderAccess, parts: readonly string[]): boolean {
    const writable = folder.writableSubfolder?.split("/") ?? [];
    return parts.length <= writable.length && parts.every((part, index) => writable[index] === part);
}

/**
 * Marks the writable subfolder in the list of a read-only folder. For the sandbox it is not read-only: new files go into
 * it. For the person, it and the folders above it are `fixed`.
 */
export function showWritableSubfolder(listed: Record<string, any>, folder: FolderAccess, listedPath: string, by: FolderChangeBy = "sandbox"): void {
    if (folder.readOnly !== true || !folder.writableSubfolder) return;
    const above = listedPath.split("/").filter((part) => part !== "" && part !== ".");
    for (const entry of listed.entries ?? []) {
        if (entry.kind !== "dir" || !isFixedPath(folder, [...above, entry.name])) continue;
        if (by === "person") entry.fixed = true;
        else if (above.length + 1 === folder.writableSubfolder.split("/").length) delete entry.readOnly;
    }
}

/** Why a change in a read-only folder is refused, and where a change is possible. */
export function readOnlyMessage(folder: FolderAccess, by: FolderChangeBy = "sandbox"): string {
    if (by === "person" && folder.writableSubfolder) {
        return `the sandbox of this session uses the folder "${folder.writableSubfolder}", so it and the folders above it cannot be renamed, moved or deleted here`;
    }
    return folder.writableSubfolder
        ? `this folder is read-only; only files in its folder "${folder.writableSubfolder}" can be changed`
        : "this folder is read-only";
}

/** One folder of a session, as the Workspace pane shows it. */
export interface WorkspaceFileFolder {
    /** "working" for the working folder; "extra:<name>" for an extra folder. */
    id: string;
    /** What to call it: the working folder's own name, "home", or the extra folder's name. */
    name: string;
    role: "working" | "extra";
    /** The person's own folder (a deployment's default home folder). */
    home: boolean;
    root: string;
    /** Relative to the root; "" is the root itself. */
    folder: string;
    /**
     * A worker opened this folder for the session (its provider's rules
     * passed). A record names a folder before any worker checks it; the
     * portal serves only what a worker opened.
     */
    opened: boolean;
    /** Opened, and this process serves the folder's root. */
    available: boolean;
    /** An optional folder that the session's sandbox runs without now. */
    missing?: true;
    /** Only the tab shows this folder (WorkspaceProvider.foldersToShow). The sandbox does not have it, and Git runs on the portal host. */
    shown?: true;
    /** The files are only in the sandbox (ToolsSandboxProfile.ownFolders and ToolsSandboxFiles.workspaceRoots). `base` is the path there. */
    inSandbox?: true;
    /** For a folder in a sandbox: another text means another session or another sandbox. It stays the same over a sleep. */
    instance?: string;
    /** The sandbox of this folder does not run now. */
    asleep?: true;
    /** Whether a shown folder has Git. For every other folder, the one answer for the whole session counts. */
    git?: boolean;
    /** A few words about a shown folder, for the person. */
    note?: string;
    /** Why a shown folder cannot be opened now. */
    unavailable?: string;
    /** True when the effective sandbox/provider pinned this folder read-only. */
    readOnly?: boolean;
    /** The one folder directly inside a read-only folder that stays writable. */
    writableSubfolder?: string;
    /**
     * The folder's absolute path on this process's mount, the same path the
     * workers use (listSessionWorkspaceFolders only; the pane matches it
     * against the paths in the agent's tool calls). Not given to canvas apps.
     */
    base?: string;
    /** The same folder as a Windows sandbox names it (`C:\ws\...`), beside `base` for a Windows session. */
    displayPath?: string;
}

/**
 * The folders of a session, from its workspace record and the default
 * folders its last turn used: the working folder first, then the extra
 * folders by name.
 */
export function workspaceFileFolders(view: SessionWorkspaceView | null | undefined, config?: WorkspaceFilesConfig | null): WorkspaceFileFolder[] {
    const served = new Set((config?.roots ?? []).map((root) => root.name));
    const folders: WorkspaceFileFolder[] = [];
    // Managed sandbox sessions carry their effective pinned folder set in
    // `sandboxProjection` (keeping `view.workspace` as the raw session record).
    const source = view?.sandboxProjection !== undefined && view?.sandboxProjection !== null
        ? view.sandboxProjection
        : view;
    const record = (source?.workspace ?? null) as (SessionWorkspace & {
        readOnly?: boolean;
        writableSubfolder?: string;
        extra?: Record<string, { root: string; folder?: string; required?: boolean } & FolderAccess>;
    }) | null;
    const defaults = (source?.defaults ?? null) as {
        workingFolder: { name?: string; root: string; folder?: string; required?: boolean } & FolderAccess | null;
        extra: Array<{ name: string; root: string; folder?: string; home?: true; required?: boolean } & FolderAccess>;
    } | null;
    const add = (folder: Omit<WorkspaceFileFolder, "available">) => {
        if (folders.some((existing) => existing.id === folder.id)) return;
        folders.push({ ...folder, available: folder.opened && served.has(folder.root) });
    };
    // Opened = a worker reported the folder's path (session.workspace_changed
    // with path / extraPaths), or the worker chose it as a default folder
    // (session.workspace_defaults). A record alone is only a request.
    const extraPaths = source?.extraPaths ?? {};
    if (record) {
        const folder = record.folder ?? "";
        const opened = typeof source?.path === "string" && source.path.length > 0;
        add({
            id: "working",
            name: lastSegment(folder) || record.root,
            role: "working",
            home: false,
            root: record.root,
            folder,
            opened,
            ...folderAccessOf(record),
        });
    } else if (defaults?.workingFolder) {
        add({
            id: "working",
            name: "home",
            role: "working",
            home: true,
            root: defaults.workingFolder.root,
            folder: defaults.workingFolder.folder ?? "",
            opened: true,
            ...folderAccessOf(defaults.workingFolder),
        });
    }
    for (const [name, extra] of Object.entries(record?.extra ?? {})) {
        const opened = typeof extraPaths[name] === "string" && extraPaths[name].length > 0;
        add({
            id: `extra:${name}`,
            name,
            role: "extra",
            home: false,
            root: extra.root,
            folder: extra.folder ?? "",
            opened,
            ...folderAccessOf(extra),
        });
    }
    for (const extra of defaults?.extra ?? []) {
        add({
            id: `extra:${extra.name}`,
            name: extra.name,
            role: "extra",
            home: extra.home === true,
            root: extra.root,
            folder: extra.folder ?? "",
            opened: true,
            ...folderAccessOf(extra),
        });
    }
    for (const missing of view?.sandboxProjection?.missing ?? []) {
        add({
            id: `extra:${missing.name}`,
            name: missing.name,
            role: "extra",
            home: missing.home === true,
            root: missing.root,
            folder: missing.folder ?? "",
            opened: false,
            missing: true,
        });
    }
    for (const { name, root, folder, note, unavailable } of view?.sandboxProjection?.shown ?? []) {
        add({
            id: `shown:${name}`,
            name,
            role: "extra",
            home: false,
            root,
            folder,
            opened: !unavailable,
            readOnly: true,
            shown: true,
            ...(note ? { note } : {}),
            ...(unavailable ? { unavailable } : {}),
        });
    }
    const inside = view?.sandboxProjection?.filesInSandbox;
    if (inside) {
        for (const [index, folder] of folders.entries()) {
            const base = folder.role === "working" ? source?.path : extraPaths[folder.name];
            if (folder.shown || folder.home || folder.missing || !base || !inside.roots.includes(folder.root)) continue;
            const { id, name, role, home, root, folder: at } = folder;
            const { note, instance, unavailable, asleep } = inside;
            folders[index] = {
                id, name, role, home, root, folder: at, opened: !unavailable, available: !unavailable, readOnly: true, inSandbox: true, base, note, instance,
                ...(unavailable ? { unavailable } : {}),
                ...(asleep ? { asleep } : {}),
            };
        }
    }
    // Not `add`: this process serves no root for them, and asks the sandbox.
    for (const { name, path, note, instance, unavailable, asleep } of view?.sandboxProjection?.own ?? []) {
        folders.push({
            id: `sandbox:${name}`,
            name,
            role: "extra",
            home: false,
            root: "",
            folder: "",
            opened: !unavailable,
            available: !unavailable,
            readOnly: true,
            inSandbox: true,
            base: path,
            note,
            instance,
            ...(unavailable ? { unavailable } : {}),
            ...(asleep ? { asleep } : {}),
        });
    }
    return folders;
}

function lastSegment(folder: string): string {
    const parts = folder.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? "";
}

/** A path inside a folder: relative, no NUL, at most 4096 characters. "" is the folder itself. */
export function checkWorkspaceFilePath(value: unknown): string {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") throw fileError(C.PATH_INVALID, "the path must be a string");
    if (value.length > 4096) throw fileError(C.PATH_INVALID, "the path is longer than 4096 characters");
    if (value.includes("\0")) throw fileError(C.PATH_INVALID, "the path has a NUL character");
    if (value.startsWith("/")) throw fileError(C.PATH_INVALID, "the path must be relative to the folder");
    return value.replace(/\/+$/, "");
}

/** The absolute folder a folder id names, on this process's mount. */
export function resolveWorkspaceFileFolder(folders: WorkspaceFileFolder[], folderId: unknown, config: WorkspaceFilesConfig): { folder: WorkspaceFileFolder; base: string; rootPath: string } {
    const folder = folders.find((candidate) => candidate.id === folderId);
    // A folder in the sandbox has no place on this process's mount.
    if (!folder || folder.inSandbox) throw fileError(C.FOLDER_UNKNOWN, `the session has no folder "${String(folderId)}"`);
    if (folder.opened === false) throw fileError(C.NOT_OPENED, `the session's worker has not opened "${folder.name}" yet`);
    const root = config.roots.find((candidate) => candidate.name === folder.root);
    if (!root) throw fileError(C.ROOT_UNAVAILABLE, `this portal does not serve the root "${folder.root}"`);
    const base = folder.folder ? `${root.path.replace(/\/+$/, "")}/${folder.folder}` : root.path;
    return { folder, base, rootPath: root.path };
}

// ─── The child process ────────────────────────────────────────────────
// One call per process: a JSON request on stdin, a JSON answer on stdout.

// Linux: every path is opened once and checked through /proc/self/fd
// (O_PATH, O_NOFOLLOW), and the call fails closed without them.
const CONFINED_FILES_SCRIPT = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
let C = {};
const FENCE_MODE = process.env.PS_COMMIT_FENCE === "1";
let stdinBuf = "";
let stdinEnded = false;
const lineWaiters = [];
function popLine() {
  const nl = stdinBuf.indexOf("\\n");
  if (nl >= 0) {
    const line = stdinBuf.slice(0, nl);
    stdinBuf = stdinBuf.slice(nl + 1);
    return line;
  }
  return null;
}
function nextLine() {
  const ready = popLine();
  if (ready !== null) return Promise.resolve(ready);
  if (stdinEnded) return Promise.resolve(null);
  return new Promise((resolve) => lineWaiters.push(resolve));
}
if (FENCE_MODE) {
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    stdinBuf += chunk;
    while (lineWaiters.length > 0) {
      const line = popLine();
      if (line === null) break;
      lineWaiters.shift()(line);
    }
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    while (lineWaiters.length > 0) {
      const line = popLine();
      lineWaiters.shift()(line);
    }
  });
  (async () => {
    let answer;
    try {
      const firstLine = await nextLine();
      if (firstLine === null) throw err("WORKSPACE_FILES_IO", "empty file call request");
      const q = JSON.parse(firstLine);
      C = q.codes;
      // They have no rename that asks: one look before they change anything.
      if (q.op === "delete" || q.op === "mkdir") await checkCommitFence(q);
      answer = await runFresh(q);
    } catch (e) { answer = failure(e); }
    process.stdout.write(JSON.stringify(answer) + "\\n");
    process.stdin.destroy();
  })();
} else {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    let answer;
    try {
      const q = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      C = q.codes;
      answer = runFresh(q);
    } catch (e) { answer = failure(e); }
    process.stdout.write(JSON.stringify(answer));
  });
}
async function checkCommitFence(q) {
  if (!FENCE_MODE || !q || !q.commitFence) return;
  const asked = performance.now();
  process.stdout.write(JSON.stringify({ __psCommitFence: true }) + "\\n");
  const raw = await nextLine();
  let decision = null;
  try { decision = raw ? JSON.parse(raw) : null; } catch { decision = null; }
  // This process or its machine stood still: the lock can be over by now.
  if (performance.now() - asked > ${SANDBOX_FILE_CALL_LIMITS.timeoutMs}) decision = null;
  if (!decision || decision.allow !== true) {
    throw err(
      (decision && decision.code) || "WORKSPACE_BUSY",
      (decision && decision.message) || "Writer lease lost before commit; temporary file deleted without renaming.",
      { commitFenceRejected: true },
    );
  }
}
const err = (code, message, extra) => Object.assign(new Error(message), { psCode: code }, extra || {});
/** Something changed already. Only without this, an error means that nothing happened. */
let touched = false;
function failure(e) {
  if (e && e.psCode) return Object.assign(
    { ok: false, code: e.psCode, message: e.message, unchanged: !touched },
    e.etag !== undefined ? { etag: e.etag } : {},
    e.size !== undefined ? { size: e.size } : {},
    e.commitFenceRejected === true ? { commitFenceRejected: true } : {},
  );
  const map = { ENOENT: C.NOT_FOUND, EACCES: C.READ_ONLY, EPERM: C.READ_ONLY, EROFS: C.READ_ONLY, EEXIST: C.EXISTS, ENOTEMPTY: C.NOT_EMPTY, EISDIR: C.NOT_A_FILE, ENOTDIR: C.NOT_A_FOLDER };
  const code = (e && map[e.code]) || C.IO;
  const fixed = {
    [C.READ_ONLY]: "the folder or file is read-only",
    [C.NOT_FOUND]: "no such file or folder",
    [C.EXISTS]: "a file or folder with this name already exists",
    [C.NOT_EMPTY]: "the folder is not empty",
    [C.NOT_A_FILE]: "not a file",
    [C.NOT_A_FOLDER]: "not a folder",
  };
  const message = fixed[code] || String((e && e.message) || e).replace(/\\/proc\\/self\\/fd\\/\\d+(?:\\/)?/g, "");
  return { ok: false, code, message, unchanged: !touched };
}
const inside = (child, parent) => { const r = path.relative(parent, child); return r === "" || !(r === ".." || r.startsWith(".." + path.sep) || path.isAbsolute(r)); };
const tag = (buf) => "sha256:" + crypto.createHash("sha256").update(buf).digest("hex");
const mb = (n) => Math.round(n / 1048576) + " MB";
const PROC_FD = "/proc/self/fd";
const O_CLOEXEC = fs.constants.O_CLOEXEC || 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;
const O_PATH = fs.constants.O_PATH || (process.platform === "linux" ? 0o10000000 : 0);
function closeQuiet(fd) { if (typeof fd === "number" && fd >= 0) { try { fs.closeSync(fd); } catch {} } }
function fdPath(fd) {
  const p = fs.readlinkSync(PROC_FD + "/" + fd);
  if (!p.startsWith("/")) throw err(C.OUTSIDE, "the path resolves outside the folder");
  return p;
}
function assertFdInside(loc, fd) {
  const p = fdPath(fd);
  if (!inside(p, loc.realBase)) throw err(C.OUTSIDE, "the path resolves outside the folder");
  return p;
}
function readFdBounded(fd, maxBytes) {
  const chunks = [];
  let total = 0, pos = 0;
  const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
  while (true) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, maxBytes + 1 - total), pos);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    total += n; pos += n;
    if (total > maxBytes) throw err(C.TOO_LARGE, "larger than " + mb(maxBytes), { size: total });
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}
// The folder in a person's home that sandboxes can write. A command there can plant a link, keep a file open, or give it a
// second name. So below it no call follows a link, and what leaves a provider's folder is a copy.
// A disk can ignore case, so .Sandbox counts too.
const sandboxAt = (parts) => parts.findIndex((part) => part.toLowerCase() === ".sandbox");
const belowSandbox = (p) => sandboxAt(p.split(path.sep)) >= 0;
// The provider's folder that a real path is in, or nothing.
const sandboxPart = (p) => { const parts = p.split(path.sep), at = sandboxAt(parts); return at < 0 ? "" : parts.slice(0, at + 2).join(path.sep); };
const linkRefused = (loc) => err(C.OUTSIDE, loc.inSandboxFolder ? "the path goes through a link, and links below .sandbox are not followed" : "the path goes through a link; canvas apps do not follow links");
const copyRefusesLink = (name) => err(C.PATH_INVALID, "it has a link (\\"" + name + "\\"), and a link from a sandbox is not moved out");
const copyRefusesSpecial = (name) => err(C.PATH_INVALID, "it has a special file (\\"" + name + "\\"), and that cannot be moved");
const copyChanged = () => err(C.CONFLICT, "it changed while it was copied, so it was not moved; try again");
const copyLeftSome = () => err(C.CONFLICT, "it was copied to the new place, but something in it changed meanwhile, so the old one is still there too");
const copyName = () => ".ps-move-" + crypto.randomBytes(8).toString("hex") + ".tmp";
const sameVersions = (a, b) => a.size === b.size && [...a].every(([name, version]) => b.get(name) === version);
const copyTooLarge = (max) => err(C.TOO_LARGE, "moving out of a sandbox's folder copies the files; the limit is " + mb(max) + " in all");
// Open a path once, check its real path through /proc/self/fd AFTER opening,
// and require it inside realBase (plus noLinks when requested).
function openChecked(loc, p, flags, noLinks, expectedReal) {
  let fd;
  try { fd = fs.openSync(p, flags | (noLinks ? O_NOFOLLOW : 0) | O_CLOEXEC); }
  catch (e) {
    if (noLinks && (e.code === "ELOOP" || ((flags & O_DIRECTORY) && e.code === "ENOTDIR"))) {
      try { if (fs.lstatSync(p).isSymbolicLink()) throw linkRefused(loc); }
      catch (le) { if (le && le.psCode) throw le; }
    }
    throw e;
  }
  let real;
  try {
    real = assertFdInside(loc, fd);
    if (noLinks && (((flags & O_PATH) && fs.fstatSync(fd).isSymbolicLink()) || real !== (expectedReal || p))) {
      throw linkRefused(loc);
    }
  } catch (e) { closeQuiet(fd); throw e; }
  return { fd, real };
}
function openParent(loc, targetPath, createParents, allowProtected) {
  const parentPath = path.dirname(targetPath);
  let dirFd, dirReal;
  if (createParents) {
    dirFd = fs.openSync(PROC_FD + "/" + loc.baseFd, O_PATH | O_DIRECTORY | O_CLOEXEC);
    dirReal = loc.realBase;
    try {
      const relParent = path.relative(loc.realBase, parentPath);
      for (const seg of (relParent ? relParent.split(path.sep).filter(Boolean) : [])) {
        const segPath = PROC_FD + "/" + dirFd + "/" + seg;
        const expected = path.join(dirReal, seg);
        let next;
        try { next = openChecked(loc, segPath, O_PATH | O_DIRECTORY, loc.noLinks, expected); }
        catch (e) {
          if (e.code !== "ENOENT") throw e;
          const pWhy = protectedAt(loc, expected);
          if (pWhy) throw err(C.READ_ONLY, pWhy);
          try { fs.mkdirSync(segPath); touched = true; } catch (me) { if (me.code !== "EEXIST") throw me; }
          next = openChecked(loc, segPath, O_PATH | O_DIRECTORY, true, expected);
        }
        closeQuiet(dirFd); dirFd = next.fd; dirReal = next.real;
      }
    } catch (e) { closeQuiet(dirFd); throw e; }
  } else {
    const d = openChecked(loc, parentPath, O_PATH | O_DIRECTORY, loc.noLinks);
    dirFd = d.fd; dirReal = d.real;
  }
  const name = path.basename(targetPath);
  if (!allowProtected) {
    const pWhy = protectedWhy(loc, targetPath, path.join(dirReal, name));
    if (pWhy) { closeQuiet(dirFd); throw err(C.READ_ONLY, pWhy); }
  }
  return { dirFd, dirReal, name, dirPath: PROC_FD + "/" + dirFd };
}
function checkLeafLink(loc, dirReal, childPath) {
  const lt = fs.readlinkSync(childPath);
  if (loc.noLinks) throw linkRefused(loc);
  const resolved = path.resolve(dirReal, lt);
  if (!inside(resolved, loc.realBase)) throw err(C.OUTSIDE, "the path resolves outside the folder");
  const why = protectedAt(loc, resolved);
  if (why) throw err(C.READ_ONLY, why);
}
function rmConfined(loc, parentFd, name) {
  const cp = PROC_FD + "/" + parentFd + "/" + name;
  const l = fs.lstatSync(cp);
  if (!l.isDirectory()) { fs.unlinkSync(cp); touched = true; return; }
  const sub = fs.openSync(cp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  try { assertFdInside(loc, sub); for (const c of fs.readdirSync(PROC_FD + "/" + sub)) rmConfined(loc, sub, c); }
  finally { closeQuiet(sub); }
  fs.rmdirSync(cp);
  touched = true;
}
function copyConfined(locFrom, spFd, sName, locTo, dpFd, dName, maxBytes) {
  const sp = PROC_FD + "/" + spFd + "/" + sName, dp = PROC_FD + "/" + dpFd + "/" + dName;
  const l = fs.lstatSync(sp);
  if (l.isSymbolicLink()) {
    if (locFrom.refusesLinks) throw copyRefusesLink(sName);
    fs.symlinkSync(fs.readlinkSync(sp), dp);
    return;
  }
  if (l.isDirectory()) {
    const sd = fs.openSync(sp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    let dd = -1;
    try {
      assertFdInside(locFrom, sd);
      const st = fs.fstatSync(sd);
      fs.mkdirSync(dp, { mode: (st.mode & 0o7777) | 0o700 });
      dd = fs.openSync(dp, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      assertFdInside(locTo, dd);
      for (const c of fs.readdirSync(PROC_FD + "/" + sd)) copyConfined(locFrom, sd, c, locTo, dd, c, maxBytes);
      fs.fchmodSync(dd, st.mode & 0o7777);
      try { fs.futimesSync(dd, st.atime, st.mtime); } catch {}
    } finally { closeQuiet(dd); closeQuiet(sd); }
    return;
  }
  if (l.isFile()) {
    const sf = fs.openSync(sp, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    let df = -1;
    try {
      assertFdInside(locFrom, sf);
      const st = fs.fstatSync(sf);
      df = fs.openSync(dp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW | O_CLOEXEC, st.mode & 0o7777);
      fs.writeFileSync(df, readFdBounded(sf, maxBytes));
      fs.fchmodSync(df, st.mode & 0o7777);
      try { fs.futimesSync(df, st.atime, st.mtime); } catch {}
    } finally { closeQuiet(df); closeQuiet(sf); }
  }
}
function openSubDirNoFollow(loc, rootDirFd, rel) {
  let fd = fs.openSync(PROC_FD + "/" + rootDirFd, O_PATH | O_DIRECTORY | O_CLOEXEC);
  try {
    for (const seg of (rel ? rel.split("/").filter(Boolean) : [])) {
      const next = fs.openSync(PROC_FD + "/" + fd + "/" + seg, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      try { assertFdInside(loc, next); } catch (ae) { closeQuiet(next); throw ae; }
      closeQuiet(fd); fd = next;
    }
    return fd;
  } catch (e) { closeQuiet(fd); throw e; }
}
// Pin the root marker and walk from rootFd to base one component at a time
// with O_PATH | O_NOFOLLOW | O_DIRECTORY so search-only dirs pass through and
// a symlinked session folder cannot escape.
function locate(base, rootPath, rel, q) {
  if (!fs.existsSync(PROC_FD) || !O_NOFOLLOW || !O_DIRECTORY || !O_PATH) {
    throw err(C.IO, "confined file access requires /proc/self/fd, O_NOFOLLOW, O_DIRECTORY, and O_PATH");
  }
  let rootFd;
  try { rootFd = fs.openSync(rootPath, O_PATH | O_DIRECTORY | O_CLOEXEC); }
  catch { throw err(C.ROOT_UNAVAILABLE, "the root is missing here"); }
  let realRoot, baseFd = -1, baseRel = "";
  try {
    realRoot = fdPath(rootFd);
    if (q && q.requireMarker) {
      let hasMarker = false;
      try { hasMarker = fs.lstatSync(PROC_FD + "/" + rootFd + "/.pilotswarm-export").isFile(); } catch {}
      if (!hasMarker) {
        throw err(C.ROOT_UNAVAILABLE, "the root is not mounted here: it has no .pilotswarm-export marker (or set PORTAL_WORKSPACE_REQUIRE_MARKER=false)");
      }
    }
    const resolvedRoot = path.resolve(rootPath), resolvedBase = path.resolve(base);
    if (!inside(resolvedBase, resolvedRoot)) throw err(C.OUTSIDE, "the path leaves the folder");
    baseRel = path.relative(resolvedRoot, resolvedBase);
    baseFd = fs.openSync(PROC_FD + "/" + rootFd, O_PATH | O_DIRECTORY | O_CLOEXEC);
    for (const seg of (baseRel ? baseRel.split(path.sep).filter(Boolean) : [])) {
      let next;
      try { next = fs.openSync(PROC_FD + "/" + baseFd + "/" + seg, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); }
      catch (e) {
        closeQuiet(baseFd); baseFd = -1;
        if (isStale(e)) throw e;
        throw err(e && (e.code === "ENOENT" || e.code === "ELOOP" || e.code === "ENOTDIR") ? C.NOT_FOUND : C.IO, "the folder is missing or unreadable");
      }
      closeQuiet(baseFd); baseFd = next;
    }
  } finally { closeQuiet(rootFd); }
  let realBase;
  try {
    realBase = fdPath(baseFd);
    const expectedBase = baseRel ? path.join(realRoot, baseRel) : realRoot;
    if (realBase !== expectedBase) throw err(C.NOT_FOUND, "the folder is missing or unreadable");
  } catch (e) { closeQuiet(baseFd); throw e; }
  const target = path.resolve(realBase, rel || ".");
  if (!inside(target, realBase)) { closeQuiet(baseFd); throw err(C.OUTSIDE, "the path leaves the folder"); }
  const inSandboxFolder = belowSandbox(path.join(baseRel, path.relative(realBase, target)));
  return { baseFd, realBase, realRoot, target, real: target, rel: path.relative(realBase, target), noLinks: Boolean(q && q.noLinks) || inSandboxFolder, inSandboxFolder };
}
function protectedAt(loc, t) {
  if (!t) return null;
  if (path.relative(loc.realBase, t).split(path.sep).some((part) => part.toLowerCase() === ".git")) return "files inside .git are read-only here";
  if (path.basename(t).toLowerCase() === ".pilotswarm-export" && path.dirname(t) === loc.realRoot) return "the root's marker file is read-only";
  return null;
}
// Read-only: the path as written, and where it really goes (a link to .git
// is .git; on a disk that ignores case, .GIT is .git).
function protectedWhy(loc, target, real) {
  if (target) return protectedAt(loc, target) || protectedAt(loc, real);
  return protectedAt(loc, loc.target) || protectedAt(loc, loc.real);
}
function kindOf(st) { return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other"; }
function canWrite(p) { try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; } }
function canWriteNoFollow(p) {
  let fd = -1;
  try {
    fd = fs.openSync(p, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    if (fs.fstatSync(fd).isSymbolicLink()) return false;
    return canWrite(PROC_FD + "/" + fd);
  } catch { return false; }
  finally { closeQuiet(fd); }
}
function withLoc(loc, fn) {
  let res;
  try { res = fn(loc); } catch (e) { closeQuiet(loc.baseFd); throw e; }
  if (res && typeof res.then === "function") return res.finally(() => closeQuiet(loc.baseFd));
  closeQuiet(loc.baseFd);
  return res;
}
// Another machine can replace or delete a file while it is open here. Linux
// then reports a stale handle (116). A read follows the path again: to the new
// file, or to nothing. A write is not repeated.
const READ_OPS = ["list", "stat", "read", "zip", "find", "repos"];
const isStale = (e) => Boolean(e) && e.errno === -116;
function runFresh(q) {
  for (let tries = 1; ; tries++) {
    try { return run(q); }
    catch (e) {
      if (!isStale(e) || !READ_OPS.includes(q.op)) throw e;
      if (tries === 3) throw err(C.BUSY, "the file or folder keeps changing; try again in a moment");
    }
  }
}
function run(q) {
  if (q.op === "move") return move(q);
  const loc = locate(q.base, q.rootPath, q.path, q);
  return withLoc(loc, (l) => {
    switch (q.op) {
      case "list": return list(l, q);
      case "stat": return stat(l, q);
      case "read": return read(l, q);
      case "write": return write(l, q);
      case "mkdir": return mkdir(l, q);
      case "delete": return remove(l, q);
      case "zip": return zip(l, q);
      case "find": return find(l, q);
      case "repos": return repos(l, q);
      default: throw err(C.PATH_INVALID, "unknown operation");
    }
  });
}
function compileTransientMatchers(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return null;
  const list = [];
  for (const p of patterns) {
    if (typeof p !== "string" || !p || p.length > 64 || p.includes("/") || p.includes("\\\\")) continue;
    const collapsed = p.replace(/\\*+/g, "*");
    if (!/[^*?]/.test(collapsed)) continue;
    list.push(collapsed);
  }
  return list.length > 0 ? list : null;
}
function matchGlobLinear(text, pattern) {
  let ti = 0, pi = 0, starIdx = -1, matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) { ti += 1; pi += 1; }
    else if (pi < pattern.length && pattern[pi] === "*") { starIdx = pi; matchIdx = ti; pi += 1; }
    else if (starIdx !== -1) { pi = starIdx + 1; matchIdx += 1; ti = matchIdx; }
    else return false;
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1;
  return pi === pattern.length;
}
function isTransientName(name, matchers) {
  if (!matchers) return false;
  for (const p of matchers) if (matchGlobLinear(name, p)) return true;
  return false;
}
function list(loc, q) {
  const { fd: dirFd, real: dirReal } = openChecked(loc, loc.target, O_PATH | O_DIRECTORY, loc.noLinks);
  const dirPath = PROC_FD + "/" + dirFd;
  try {
  const transient = compileTransientMatchers(q.transientEntryPatterns);
  // Folders first, then by name, BEFORE the cut: a long folder keeps its
  // subfolders and the first names, not whatever the disk returned first.
  const dirents = fs.readdirSync(dirPath, { withFileTypes: true })
    .filter((d) => !isTransientName(d.name, transient))
    .sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  const readOnlyHere = q.readOnly === true || Boolean(protectedWhy(loc, loc.target, dirReal)) || !canWrite(dirPath);
  const entries = [];
  for (const d of dirents.slice(0, q.maxEntries)) {
    const childPath = dirPath + "/" + d.name;
    const full = path.join(loc.target, d.name);
    const entry = { name: d.name, kind: "other", size: 0, mtimeMs: 0 };
    try {
      const l = fs.lstatSync(childPath);
      entry.mtimeMs = l.mtimeMs;
      let realFull = path.join(dirReal, d.name);
      if (l.isSymbolicLink()) {
        entry.kind = "link";
        realFull = null;
        try {
          const t = openChecked(loc, childPath, O_PATH, false);
          try { const s = fs.fstatSync(t.fd); entry.target = kindOf(s); entry.size = s.isFile() ? s.size : 0; realFull = t.real; }
          finally { closeQuiet(t.fd); }
        } catch (le) { entry.target = le && le.psCode === C.OUTSIDE ? "outside" : "missing"; }
      } else {
        entry.kind = kindOf(l);
        if (l.isFile()) entry.size = l.size;
      }
      if (readOnlyHere || protectedWhy(loc, full, realFull) || (entry.kind !== "link" && !canWriteNoFollow(childPath))) entry.readOnly = true;
    } catch {}
    entries.push(entry);
  }
  const isDir = (e) => e.kind === "dir" || (e.kind === "link" && e.target === "dir");
  entries.sort((a, b) => (isDir(b) - isDir(a)) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  return { ok: true, entries, truncated: dirents.length > q.maxEntries, readOnly: readOnlyHere };
  } finally { closeQuiet(dirFd); }
}
function stat(loc, q) {
  const { fd } = openChecked(loc, loc.target, O_PATH, loc.noLinks);
  try {
    const st = fs.fstatSync(fd);
    const answer = { ok: true, kind: kindOf(st), size: st.isFile() ? st.size : 0, mtimeMs: st.mtimeMs };
    if (st.isFile() && st.size <= q.maxBytes) {
      let rfd = -1;
      try {
        rfd = fs.openSync(PROC_FD + "/" + fd, fs.constants.O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        answer.etag = tag(readFdBounded(rfd, q.maxBytes));
      } catch (e) { if (!e || e.psCode !== C.TOO_LARGE) throw e; }
      finally { closeQuiet(rfd); }
    }
    return answer;
  } finally { closeQuiet(fd); }
}
function read(loc, q) {
  if (loc.rel === "") throw err(C.NOT_A_FILE, "not a file");
  let p = openParent(loc, loc.target, false, true);
  let fd = -1, rfd = -1, real = "";
  try {
    fd = fs.openSync(p.dirPath + "/" + p.name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    if (fs.fstatSync(fd).isSymbolicLink()) {
      closeQuiet(fd); fd = -1;
      if (loc.noLinks) throw linkRefused(loc);
      const linked = openChecked(loc, p.dirPath + "/" + p.name, O_PATH, false);
      fd = linked.fd; real = linked.real;
      if (real === loc.realBase) throw err(C.NOT_A_FILE, "not a file");
      const np = openParent(loc, real, false, true);
      closeQuiet(p.dirFd); p = np;
    } else {
      real = assertFdInside(loc, fd);
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw err(C.NOT_A_FILE, "not a file");
    if (st.size > q.maxBytes) throw err(C.TOO_LARGE, "larger than " + mb(q.maxBytes), { size: st.size });
    rfd = fs.openSync(PROC_FD + "/" + fd, fs.constants.O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    const buf = readFdBounded(rfd, q.maxBytes);
    return { ok: true, contentBase64: buf.toString("base64"), size: buf.length, mtimeMs: st.mtimeMs, etag: tag(buf), readOnly: q.readOnly === true || Boolean(protectedWhy(loc, loc.target, real)) || !canWrite(PROC_FD + "/" + fd) || !canWrite(p.dirPath) };
  } finally { closeQuiet(rfd); closeQuiet(fd); closeQuiet(p.dirFd); }
}
/** A command can change the file while the parent process answers, and the content is written. So look once more, right before the change. */
function refuseNewerFile(target, q) {
  if (q.ifMatch === undefined) return;
  let current = null;
  try {
    const fd = fs.openSync(target, fs.constants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
    try { current = tag(fs.readFileSync(fd)); } finally { closeQuiet(fd); }
  } catch (e) { if (e.code !== "ENOENT") current = undefined; }
  if (current === q.ifMatch) return;
  if (q.ifMatch === null) throw err(C.EXISTS, "a file with this name already exists");
  throw err(C.CONFLICT, current === null ? "the file was deleted since it was read" : "the file changed since it was read", { etag: current });
}
function refuseTakenName(target) {
  try { fs.lstatSync(target); } catch (e) { if (e.code === "ENOENT") return; throw e; }
  throw err(C.EXISTS, "something with that name is already there");
}
function write(loc, q) {
  if (q.readOnly === true) throw err(C.READ_ONLY, "this folder is read-only");
  const why0 = protectedAt(loc, loc.target);
  if (why0) throw err(C.READ_ONLY, why0);
  if (loc.rel === "") throw err(C.NOT_A_FILE, "the folder itself is not a file");
  const buf = Buffer.from(q.contentBase64 || "", "base64");
  if (buf.length > q.maxBytes) throw err(C.TOO_LARGE, "larger than " + mb(q.maxBytes), { size: buf.length });
  const hasIfMatch = typeof q.ifMatch === "string";
  let p;
  try { p = openParent(loc, loc.target, !hasIfMatch && Boolean(q.createParents)); }
  catch (e) {
    if (hasIfMatch && e && e.code === "ENOENT") throw err(C.CONFLICT, "the file was deleted since it was read", { etag: null });
    throw e;
  }
  let mode, exists = false;
  try {
    let fileFd = -1;
    try {
      fileFd = fs.openSync(p.dirPath + "/" + p.name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    } catch (e) {
      if (e.code === "ENOENT") {
        if (hasIfMatch) throw err(C.CONFLICT, "the file was deleted since it was read", { etag: null });
      } else throw e;
    }
    if (fileFd >= 0 && fs.fstatSync(fileFd).isSymbolicLink()) {
      closeQuiet(fileFd); fileFd = -1;
      if (loc.noLinks) throw linkRefused(loc);
      const linked = openChecked(loc, p.dirPath + "/" + p.name, O_PATH, false);
      fileFd = linked.fd;
      try {
        const lWhy = protectedWhy(loc, loc.target, linked.real);
        if (lWhy) throw err(C.READ_ONLY, lWhy);
        const np = openParent(loc, linked.real, false);
        closeQuiet(p.dirFd); p = np;
      } catch (le) { closeQuiet(fileFd); fileFd = -1; throw le; }
    }
    if (fileFd >= 0) {
      try {
        const fReal = assertFdInside(loc, fileFd);
        const fWhy = protectedWhy(loc, loc.target, fReal);
        if (fWhy) throw err(C.READ_ONLY, fWhy);
        const st = fs.fstatSync(fileFd);
        if (!st.isFile()) throw err(C.NOT_A_FILE, "not a file");
        if (q.ifMatch === null) throw err(C.EXISTS, "a file with this name already exists");
        if (hasIfMatch) {
          let rfd = -1;
          try {
            rfd = fs.openSync(PROC_FD + "/" + fileFd, fs.constants.O_RDONLY | O_NONBLOCK | O_CLOEXEC);
            const current = tag(fs.readFileSync(rfd));
            if (current !== q.ifMatch) throw err(C.CONFLICT, "the file changed since it was read", { etag: current });
          } finally { closeQuiet(rfd); }
        }
        mode = st.mode & 0o7777; exists = true;
      } finally { closeQuiet(fileFd); }
    }
  } catch (e) { closeQuiet(p.dirFd); throw e; }
  const tmp = p.dirPath + "/." + p.name + ".ps-" + process.pid + "-" + Date.now() + ".tmp";
  const target = p.dirPath + "/" + p.name;
  let mtimeMs, tmpCreated = false;
  try {
    const tfd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode === undefined ? 0o644 : mode);
    tmpCreated = true;
    try { fs.writeFileSync(tfd, buf); if (mode !== undefined) fs.fchmodSync(tfd, mode); mtimeMs = fs.fstatSync(tfd).mtimeMs; }
    finally { closeQuiet(tfd); }
  } catch (e) {
    if (tmpCreated) { try { fs.unlinkSync(tmp); } catch {} }
    closeQuiet(p.dirFd); throw e;
  }
  if (FENCE_MODE && q.commitFence) {
    return (async () => {
      try {
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla LookAtLock
        await checkCommitFence(q);
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla Rename
        refuseNewerFile(target, q);
        fs.renameSync(tmp, target);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch {}
        throw e;
      } finally { closeQuiet(p.dirFd); }
      return { ok: true, etag: tag(buf), size: buf.length, mtimeMs, created: !exists };
    })();
  }
  try {
    refuseNewerFile(target, q);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  } finally { closeQuiet(p.dirFd); }
  return { ok: true, etag: tag(buf), size: buf.length, mtimeMs, created: !exists };
}
function mkdir(loc, q) {
  if (q && q.readOnly === true) throw err(C.READ_ONLY, "this folder is read-only");
  const why = protectedAt(loc, loc.target);
  if (why) throw err(C.READ_ONLY, why);
  if (loc.rel === "") throw err(C.EXISTS, "a file or folder with this name already exists");
  const p = openParent(loc, loc.target, false);
  try { fs.mkdirSync(p.dirPath + "/" + p.name); return { ok: true }; }
  finally { closeQuiet(p.dirFd); }
}
function remove(loc, q) {
  if (q.readOnly === true) throw err(C.READ_ONLY, "this folder is read-only");
  const why = protectedAt(loc, loc.target);
  if (why) throw err(C.READ_ONLY, why);
  if (loc.rel === "") throw err(C.PATH_INVALID, "the folder itself cannot be deleted here");
  const p = openParent(loc, loc.target, false);
  try {
    const childPath = p.dirPath + "/" + p.name;
    const l = fs.lstatSync(childPath);
    // A link that a sandbox made can go: only the link is deleted, and nothing follows it.
    if (l.isSymbolicLink() && !loc.inSandboxFolder) checkLeafLink(loc, p.dirReal, childPath);
    if (l.isDirectory()) {
      if (q.recursive) rmConfined(loc, p.dirFd, p.name);
      else fs.rmdirSync(childPath);
    } else fs.unlinkSync(childPath);
    return { ok: true };
  } finally { closeQuiet(p.dirFd); }
}
function move(q) {
  if (q.readOnly === true || q.toReadOnly === true) throw err(C.READ_ONLY, "this folder is read-only");
  const from = locate(q.base, q.rootPath, q.path, q);
  let to;
  try { to = locate(q.toBase, q.toRootPath, q.toPath, { ...q, rootPath: q.toRootPath }); }
  catch (e) { closeQuiet(from.baseFd); throw e; }
  let fp = null, tp = null;
  const closeAll = () => { closeQuiet(fp && fp.dirFd); closeQuiet(tp && tp.dirFd); closeQuiet(from.baseFd); closeQuiet(to.baseFd); };
  try {
  const why = protectedAt(from, from.target) || protectedAt(to, to.target);
  if (why) throw err(C.READ_ONLY, why);
  if (from.rel === "") throw err(C.PATH_INVALID, "the folder itself cannot be moved here");
  if (to.rel === "") throw err(C.PATH_INVALID, "give the new name, not the folder");
  fp = openParent(from, from.target, false);
  const fromPath = fp.dirPath + "/" + fp.name;
  const fl = fs.lstatSync(fromPath);
  if (fl.isSymbolicLink()) checkLeafLink(from, fp.dirReal, fromPath);
  const fromReal = path.join(fp.dirReal, fp.name);
  if (inside(to.target, from.target) || inside(to.target, fromReal)) throw err(C.PATH_INVALID, "a folder cannot move into itself");
  tp = openParent(to, to.target, false);
  const toPath = tp.dirPath + "/" + tp.name;
  if (inside(path.join(tp.dirReal, tp.name), fromReal)) throw err(C.PATH_INVALID, "a folder cannot move into itself");
  refuseTakenName(toPath);
  const partOut = sandboxPart(fromReal);
  const copies = q.copy === true || (partOut !== "" && partOut !== sandboxPart(path.join(tp.dirReal, tp.name)));
  from.refusesLinks = copies;
  const rename = () => {
    if (copies) throw Object.assign(new Error("it is copied"), { code: "EXDEV" });
    fs.renameSync(fromPath, toPath);
  };
  const versionOf = (cp, l) => {
    // By open(): on a network drive, lstat can answer from before a change.
    let v = l;
    if (l.isFile()) {
      const f = fs.openSync(cp, O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
      try { v = fs.fstatSync(f, { bigint: true }); } finally { closeQuiet(f); }
    }
    return v;
  };
  const versionText = (v) => [v.ino, v.size, v.mtimeNs].join(" ");
  /** Refuses what cannot be copied, and answers the version of each file, to see later what changed. */
  const measureConfined = () => {
    let total = 0;
    const versions = new Map();
    const walk = (d, n, rel) => {
      const cp = PROC_FD + "/" + d + "/" + n, l = fs.lstatSync(cp, { bigint: true });
      if (l.isSymbolicLink() ? copies : !l.isDirectory() && !l.isFile()) throw l.isSymbolicLink() ? copyRefusesLink(n) : copyRefusesSpecial(n);
      if (l.isDirectory()) {
        versions.set(rel, "folder");
        const sd = fs.openSync(cp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        try { assertFdInside(from, sd); for (const c of fs.readdirSync(PROC_FD + "/" + sd)) walk(sd, c, rel + "/" + c); }
        finally { closeQuiet(sd); }
        return;
      }
      const v = versionOf(cp, l);
      versions.set(rel, versionText(v));
      total += Number(v.size);
      if (copies && total > q.maxBytes) throw copyTooLarge(q.maxBytes);
      if (total > q.maxBytes) throw err(C.TOO_LARGE, "moving to another root copies the files; the limit is " + mb(q.maxBytes) + " in all");
    };
    walk(fp.dirFd, fp.name, "");
    return versions;
  };
  /** Deletes only what was copied and is still the same. Answers whether everything went. */
  const removeCopied = (d, n, rel) => {
    const cp = PROC_FD + "/" + d + "/" + n;
    try {
      const l = fs.lstatSync(cp, { bigint: true }), copy = copied.get(rel);
      if (!l.isDirectory()) {
        if (copy === undefined || copy !== versionText(versionOf(cp, l))) return false;
        fs.unlinkSync(cp);
        return true;
      }
      if (copy !== "folder") return false;
      const sd = fs.openSync(cp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      let all = true;
      try { assertFdInside(from, sd); for (const c of fs.readdirSync(PROC_FD + "/" + sd)) all = removeCopied(sd, c, rel + "/" + c) && all; }
      finally { closeQuiet(sd); }
      if (all) fs.rmdirSync(cp);
      return all;
    } catch (e) {
      if (e.code === "ENOENT") return true;
      if (e.code === "ENOTEMPTY" || e.code === "EEXIST" || e.code === "ENOTDIR" || e.code === "ELOOP") return false;
      throw e;
    }
  };
  const tmpName = copyName(), tmpPath = tp.dirPath + "/" + tmpName;
  let made = false;
  /** Nobody saw the copy, so this is no change. */
  const dropCopy = () => { if (!made) return; const before = touched; try { rmConfined(to, tp.dirFd, tmpName); } catch {} touched = before; };
  let copied;
  const finishCopy = () => {
    try {
      if (!sameVersions(measureConfined(), copied)) throw copyChanged();
      refuseTakenName(toPath);
      fs.renameSync(tmpPath, toPath); touched = true;
    }
    catch (e2) { dropCopy(); throw e2; }
    if (!removeCopied(fp.dirFd, fp.name, "")) throw copyLeftSome();
  };
  const copyTmp = () => {
    copied = measureConfined();
    refuseTakenName(tmpPath);
    made = true;
    try { copyConfined(from, fp.dirFd, fp.name, to, tp.dirFd, tmpName, q.maxBytes); }
    catch (e2) { dropCopy(); throw e2; }
  };
  if (FENCE_MODE && q.commitFence) {
    return (async () => {
      try {
        await checkCommitFence(q);
        // A command can take the name while the parent process answers.
        refuseTakenName(toPath);
        try { rename(); }
        catch (e) {
          if (e.code !== "EXDEV") throw e;
          copyTmp();
          try { await checkCommitFence(q); } catch (fe) { dropCopy(); throw fe; }
          finishCopy();
        }
        return { ok: true };
      } finally { closeAll(); }
    })();
  }
  try { rename(); }
  catch (e) { if (e.code !== "EXDEV") throw e; copyTmp(); finishCopy(); }
  closeAll();
  return { ok: true };
  } catch (e) { closeAll(); throw e; }
}
function zip(loc, q) {
  const fflate = require(q.fflatePath);
  const files = {};
  let total = 0, count = 0, gitSkipped = false;
  // Unix modes (os 3) keep a script executable after unzip.
  const addFileFd = (fd, name) => {
    if (protectedAt(loc, assertFdInside(loc, fd))) return;
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return;
    total += st.size;
    if (total > q.maxBytes) throw err(C.TOO_LARGE, "the files are larger than " + mb(q.maxBytes) + " in all");
    files[name] = [new Uint8Array(readFdBounded(fd, q.maxBytes - (total - st.size))), { mtime: st.mtime, os: 3, attrs: st.mode * 65536 }];
    count++;
  };
  const answer = (out) => ({ ok: true, contentBase64: Buffer.from(out).toString("base64"), size: out.length, files: count, ...(gitSkipped ? { skipped: [".git"] } : {}) });
  // Several paths in one folder (a selection): each at its own name.
  if (Array.isArray(q.paths)) {
    for (const rel of q.paths) {
      const target = path.resolve(loc.realBase, rel || ".");
      if (!inside(target, loc.realBase)) throw err(C.OUTSIDE, "the path leaves the folder");
      const normRel = path.relative(loc.realBase, target);
      if (protectedAt(loc, target)) { if (String(rel).split("/").some((part) => part.toLowerCase() === ".git")) gitSkipped = true; continue; }
      if (!normRel) { walk(loc.baseFd, loc.realBase, ""); continue; }
      const p = openParent(belowSandbox(target) ? { ...loc, noLinks: true, inSandboxFolder: true } : loc, target, false);
      try {
        const cp = p.dirPath + "/" + p.name, l = fs.lstatSync(cp);
        if (l.isSymbolicLink()) continue;
        const name = normRel.split(path.sep).join("/");
        if (l.isDirectory()) {
          let sd = -1;
          try { sd = fs.openSync(cp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); const sr = assertFdInside(loc, sd); files[name] = {}; walk(sd, sr, name + "/"); }
          catch (e) { if (e && (e.code === "ELOOP" || e.code === "ENOTDIR")) continue; throw e; }
          finally { closeQuiet(sd); }
        } else if (l.isFile()) {
          let ff = -1;
          try { ff = fs.openSync(cp, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC); addFileFd(ff, name); }
          catch (e) { if (e && e.code === "ELOOP") continue; throw e; }
          finally { closeQuiet(ff); }
        }
      } finally { closeQuiet(p.dirFd); }
    }
    return answer(fflate.zipSync(files, { level: 6 }));
  }
  const { fd: rootDirFd, real: rootDirReal } = openChecked(loc, loc.target, O_PATH | O_DIRECTORY, loc.noLinks);
  try { walk(rootDirFd, rootDirReal, ""); } finally { closeQuiet(rootDirFd); }
  return answer(fflate.zipSync(files, { level: 6 }));
  function walk(dirFd, dirReal, prefix) {
    const dirPath = PROC_FD + "/" + dirFd;
    for (const d of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (d.name === ".git" && q.skipGit) { gitSkipped = true; continue; }
      if (d.name === ".pilotswarm-export" && dirReal === loc.realRoot) continue;
      const cp = dirPath + "/" + d.name, l = fs.lstatSync(cp);
      if (l.isSymbolicLink()) continue;
      // A folder entry: fflate adds the trailing slash itself.
      if (l.isDirectory()) {
        let sd = -1;
        try { sd = fs.openSync(cp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); const sr = assertFdInside(loc, sd); files[prefix + d.name] = {}; walk(sd, sr, prefix + d.name + "/"); }
        catch (e) { if (e && (e.code === "ELOOP" || e.code === "ENOTDIR")) continue; throw e; }
        finally { closeQuiet(sd); }
        continue;
      }
      if (!l.isFile()) continue;
      let ff = -1;
      try { ff = fs.openSync(cp, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC); addFileFd(ff, prefix + d.name); }
      catch (e) { if (e && e.code === "ELOOP") continue; throw e; }
      finally { closeQuiet(ff); }
    }
  }
}
// Git repositories inside the folder (a folder that holds ".git", a folder
// or a file), breadth first, up to maxDepth levels down. A repository's own
// folders are not searched (no repositories inside repositories), nor are
// links, ".git" or node_modules.
function repos(loc, q) {
  const { fd: rootDirFd } = openChecked(loc, loc.target, O_PATH | O_DIRECTORY, loc.noLinks);
  try {
  const found = [];
  let visited = 0, truncated = false;
  const queue = [{ rel: "", depth: 0 }];
  while (queue.length) {
    const { rel, depth } = queue.shift();
    let dirents, dFd = -1;
    try { dFd = openSubDirNoFollow(loc, rootDirFd, rel); dirents = fs.readdirSync(PROC_FD + "/" + dFd, { withFileTypes: true }); }
    catch { continue; } finally { closeQuiet(dFd); }
    if (rel && dirents.some((d) => d.name === ".git" && (d.isDirectory() || d.isFile()))) {
      found.push(rel);
      if (found.length >= q.maxResults) { truncated = true; break; }
      continue;
    }
    if (depth >= q.maxDepth) continue;
    for (const d of dirents) {
      if (++visited > q.maxVisited) { truncated = true; queue.length = 0; break; }
      if (!d.isDirectory() || d.name === ".git" || d.name === "node_modules") continue;
      queue.push({ rel: rel ? rel + "/" + d.name : d.name, depth: depth + 1 });
    }
  }
  return { ok: true, repos: found.sort(), truncated };
  } finally { closeQuiet(rootDirFd); }
}
// Files and folders whose name holds the words, in any case, breadth first.
// A word with a "/" matches the path. Best first: the whole name, then the
// start of the name, then anywhere; nearer the top first.
function find(loc, q) {
  const { fd: rootDirFd } = openChecked(loc, loc.target, O_PATH | O_DIRECTORY, loc.noLinks);
  try {
  const transient = compileTransientMatchers(q.transientEntryPatterns);
  const words = String(q.query || "").toLowerCase().split(/\\s+/).filter(Boolean);
  if (!words.length) return { ok: true, matches: [], truncated: false };
  const found = [];
  let visited = 0, truncated = false;
  const queue = [""];
  while (queue.length) {
    const rel = queue.shift();
    let dirents, dFd = -1;
    try { dFd = openSubDirNoFollow(loc, rootDirFd, rel); dirents = fs.readdirSync(PROC_FD + "/" + dFd, { withFileTypes: true }); }
    catch { continue; } finally { closeQuiet(dFd); }
    for (const d of dirents) {
      if (isTransientName(d.name, transient)) continue;
      if (++visited > q.maxVisited) { truncated = true; queue.length = 0; break; }
      const childRel = rel ? rel + "/" + d.name : d.name;
      const isDir = d.isDirectory();
      if (isDir && d.name !== ".git") queue.push(childRel);
      const name = d.name.toLowerCase();
      const hay = childRel.toLowerCase();
      if (!words.every((w) => (w.includes("/") ? hay : name).includes(w))) continue;
      const first = words[0];
      const rank = name === first ? 0 : name.startsWith(first) ? 1 : 2;
      found.push({ path: childRel, kind: isDir ? "dir" : d.isFile() ? "file" : d.isSymbolicLink() ? "link" : "other", rank, depth: childRel.split("/").length });
    }
  }
  found.sort((a, b) => a.rank - b.rank || a.depth - b.depth || a.path.localeCompare(b.path));
  const matches = found.slice(0, q.maxResults).map(({ path, kind }) => ({ path, kind }));
  return { ok: true, matches, truncated: truncated || found.length > q.maxResults };
  } finally { closeQuiet(rootDirFd); }
}
`;

// Other hosts have no /proc/self/fd: main's earlier checks (the real path
// of each part, with a time-of-check race), with the same answers.
const PORTABLE_FILES_SCRIPT = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
let C = {};
const FENCE_MODE = process.env.PS_COMMIT_FENCE === "1";
let stdinBuf = "";
let stdinEnded = false;
const lineWaiters = [];
function popLine() {
  const nl = stdinBuf.indexOf("\\n");
  if (nl >= 0) {
    const line = stdinBuf.slice(0, nl);
    stdinBuf = stdinBuf.slice(nl + 1);
    return line;
  }
  return null;
}
function nextLine() {
  const ready = popLine();
  if (ready !== null) return Promise.resolve(ready);
  if (stdinEnded) return Promise.resolve(null);
  return new Promise((resolve) => lineWaiters.push(resolve));
}
if (FENCE_MODE) {
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    stdinBuf += chunk;
    while (lineWaiters.length > 0) {
      const line = popLine();
      if (line === null) break;
      lineWaiters.shift()(line);
    }
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    while (lineWaiters.length > 0) {
      const line = popLine();
      lineWaiters.shift()(line);
    }
  });
  (async () => {
    let answer;
    try {
      const firstLine = await nextLine();
      if (firstLine === null) throw err("WORKSPACE_FILES_IO", "empty file call request");
      const q = JSON.parse(firstLine);
      C = q.codes;
      answer = await run(q);
    } catch (e) { answer = failure(e); }
    process.stdout.write(JSON.stringify(answer) + "\\n");
    process.stdin.destroy();
  })();
} else {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    let answer;
    try {
      const q = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      C = q.codes;
      answer = run(q);
    } catch (e) { answer = failure(e); }
    process.stdout.write(JSON.stringify(answer));
  });
}
const err = (code, message, extra) => Object.assign(new Error(message), { psCode: code }, extra || {});
function failure(e) {
  if (e && e.psCode) return Object.assign(
    { ok: false, code: e.psCode, message: e.message },
    e.etag !== undefined ? { etag: e.etag } : {},
    e.size !== undefined ? { size: e.size } : {},
    e.commitFenceRejected === true ? { commitFenceRejected: true } : {},
  );
  const map = { ENOENT: C.NOT_FOUND, EACCES: C.READ_ONLY, EPERM: C.READ_ONLY, EROFS: C.READ_ONLY, EEXIST: C.EXISTS, ENOTEMPTY: C.NOT_EMPTY, EISDIR: C.NOT_A_FILE, ENOTDIR: C.NOT_A_FOLDER };
  const code = (e && map[e.code]) || C.IO;
  const fixed = {
    [C.READ_ONLY]: "the folder or file is read-only",
    [C.NOT_FOUND]: "no such file or folder",
    [C.EXISTS]: "a file or folder with this name already exists",
    [C.NOT_EMPTY]: "the folder is not empty",
    [C.NOT_A_FILE]: "not a file",
    [C.NOT_A_FOLDER]: "not a folder",
  };
  const message = fixed[code] || String((e && e.message) || e).replace(/\\/proc\\/self\\/fd\\/\\d+(?:\\/)?/g, "");
  return { ok: false, code, message };
}
const inside = (child, parent) => { const r = path.relative(parent, child); return r === "" || !(r === ".." || r.startsWith(".." + path.sep) || path.isAbsolute(r)); };
const tag = (buf) => "sha256:" + crypto.createHash("sha256").update(buf).digest("hex");
const mb = (n) => Math.round(n / 1048576) + " MB";
// The folder in a person's home that sandboxes can write. A command there can plant a link, keep a file open, or give it a
// second name. So below it no call follows a link, and what leaves a provider's folder is a copy.
// A disk can ignore case, so .Sandbox counts too.
const sandboxAt = (parts) => parts.findIndex((part) => part.toLowerCase() === ".sandbox");
const belowSandbox = (p) => sandboxAt(p.split(path.sep)) >= 0;
// The provider's folder that a real path is in, or nothing.
const sandboxPart = (p) => { const parts = p.split(path.sep), at = sandboxAt(parts); return at < 0 ? "" : parts.slice(0, at + 2).join(path.sep); };
const linkRefused = (loc) => err(C.OUTSIDE, loc.inSandboxFolder ? "the path goes through a link, and links below .sandbox are not followed" : "the path goes through a link; canvas apps do not follow links");
const copyRefusesLink = (name) => err(C.PATH_INVALID, "it has a link (\\"" + name + "\\"), and a link from a sandbox is not moved out");
const copyRefusesSpecial = (name) => err(C.PATH_INVALID, "it has a special file (\\"" + name + "\\"), and that cannot be moved");
const copyChanged = () => err(C.CONFLICT, "it changed while it was copied, so it was not moved; try again");
const copyLeftSome = () => err(C.CONFLICT, "it was copied to the new place, but something in it changed meanwhile, so the old one is still there too");
const copyName = () => ".ps-move-" + crypto.randomBytes(8).toString("hex") + ".tmp";
const sameVersions = (a, b) => a.size === b.size && [...a].every(([name, version]) => b.get(name) === version);
const copyTooLarge = (max) => err(C.TOO_LARGE, "moving out of a sandbox's folder copies the files; the limit is " + mb(max) + " in all");
// Where a path lands. \`target\` is the path as written; \`real\` is where it
// really goes: the real path of its nearest existing part, then the rest.
// An unmounted root is an empty local folder, so a root without its marker
// is refused (writes would land on this machine's own disk).
function locate(base, rootPath, rel, q) {
  let realRoot;
  try { realRoot = fs.realpathSync(rootPath); } catch (e) { throw err(C.ROOT_UNAVAILABLE, "the root is missing here"); }
  if (q && q.requireMarker && !fs.existsSync(path.join(realRoot, ".pilotswarm-export"))) {
    throw err(C.ROOT_UNAVAILABLE, "the root is not mounted here: it has no .pilotswarm-export marker (or set PORTAL_WORKSPACE_REQUIRE_MARKER=false)");
  }
  let realBase;
  try { realBase = fs.realpathSync(base); } catch (e) { throw err(e.code === "ENOENT" ? C.NOT_FOUND : C.IO, "the folder is missing or unreadable"); }
  const target = path.resolve(realBase, rel || ".");
  if (!inside(target, realBase)) throw err(C.OUTSIDE, "the path leaves the folder");
  const inSandboxFolder = belowSandbox(path.join(path.relative(path.resolve(rootPath), path.resolve(base)), path.relative(realBase, target)));
  // To delete a link that a sandbox made, nothing follows it.
  if (inSandboxFolder && q && q.op === "delete" && target !== realBase) {
    let parent = null;
    try { parent = fs.realpathSync(path.dirname(target)); } catch {}
    if (parent === path.dirname(target)) return { realBase, realRoot, target, real: target, rel: path.relative(realBase, target) };
  }
  let probe = target;
  const rest = [];
  while (probe !== realBase && !fs.existsSync(probe)) { rest.unshift(path.basename(probe)); probe = path.dirname(probe); }
  const realProbe = fs.realpathSync(probe);
  if (!inside(realProbe, realBase)) throw err(C.OUTSIDE, "the path resolves outside the folder");
  const real = path.join(realProbe, ...rest);
  // Canvas apps never go through a link: their declared paths are checked
  // as written, so the path must be the place.
  if (((q && q.noLinks) || inSandboxFolder) && real !== target) throw linkRefused({ inSandboxFolder });
  return { realBase, realRoot, target, real, rel: path.relative(realBase, target) };
}
function protectedAt(loc, t) {
  if (!t) return null;
  if (path.relative(loc.realBase, t).split(path.sep).some((part) => part.toLowerCase() === ".git")) return "files inside .git are read-only here";
  if (path.basename(t).toLowerCase() === ".pilotswarm-export" && path.dirname(t) === loc.realRoot) return "the root's marker file is read-only";
  return null;
}
// Read-only: the path as written, and where it really goes (a link to .git
// is .git; on a disk that ignores case, .GIT is .git).
function protectedWhy(loc, target, real) {
  if (target) return protectedAt(loc, target) || protectedAt(loc, real);
  return protectedAt(loc, loc.target) || protectedAt(loc, loc.real);
}
function realOr(p, fallback) { try { return fs.realpathSync(p); } catch { return fallback; } }
function kindOf(st) { return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other"; }
function canWrite(p) { try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; } }
function run(q) {
  // A commit fence guards ToolsSandbox writer leases, which need Linux.
  if (q.commitFence) throw err(C.IO, "a commit fence needs confined file access, which needs Linux");
  if (q.op === "move") return move(q);
  const loc = locate(q.base, q.rootPath, q.path, q);
  switch (q.op) {
    case "list": return list(loc, q);
    case "stat": return stat(loc, q);
    case "read": return read(loc, q);
    case "write": return write(loc, q);
    case "mkdir": return mkdir(loc, q);
    case "delete": return remove(loc, q);
    case "zip": return zip(loc, q);
    case "find": return find(loc, q);
    case "repos": return repos(loc, q);
    default: throw err(C.PATH_INVALID, "unknown operation");
  }
}
function compileTransientMatchers(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return null;
  const list = [];
  for (const p of patterns) {
    if (typeof p !== "string" || !p || p.length > 64 || p.includes("/") || p.includes("\\\\")) continue;
    const collapsed = p.replace(/\\*+/g, "*");
    if (!/[^*?]/.test(collapsed)) continue;
    list.push(collapsed);
  }
  return list.length > 0 ? list : null;
}
function matchGlobLinear(text, pattern) {
  let ti = 0, pi = 0, starIdx = -1, matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) { ti += 1; pi += 1; }
    else if (pi < pattern.length && pattern[pi] === "*") { starIdx = pi; matchIdx = ti; pi += 1; }
    else if (starIdx !== -1) { pi = starIdx + 1; matchIdx += 1; ti = matchIdx; }
    else return false;
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1;
  return pi === pattern.length;
}
function isTransientName(name, matchers) {
  if (!matchers) return false;
  for (const p of matchers) if (matchGlobLinear(name, p)) return true;
  return false;
}
function list(loc, q) {
  const st = fs.statSync(loc.target);
  if (!st.isDirectory()) throw err(C.NOT_A_FOLDER, "not a folder");
  // Folders first, then by name, BEFORE the cut: a long folder keeps its
  // subfolders and the first names, not whatever the disk returned first.
  const transient = compileTransientMatchers(q.transientEntryPatterns);
  const dirents = fs.readdirSync(loc.target, { withFileTypes: true })
    .filter((d) => !isTransientName(d.name, transient))
    .sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  const readOnlyHere = q.readOnly === true || Boolean(protectedWhy(loc)) || !canWrite(loc.target);
  const entries = [];
  for (const d of dirents.slice(0, q.maxEntries)) {
    const full = path.join(loc.target, d.name);
    const entry = { name: d.name, kind: "other", size: 0, mtimeMs: 0 };
    try {
      const l = fs.lstatSync(full);
      entry.mtimeMs = l.mtimeMs;
      if (l.isSymbolicLink()) {
        entry.kind = "link";
        try {
          const real = fs.realpathSync(full);
          if (!inside(real, loc.realBase)) entry.target = "outside";
          else { const s = fs.statSync(real); entry.target = kindOf(s); entry.size = s.isFile() ? s.size : 0; }
        } catch { entry.target = "missing"; }
      } else {
        entry.kind = kindOf(l);
        if (l.isFile()) entry.size = l.size;
      }
      const realFull = entry.kind === "link" ? realOr(full, null) : path.join(loc.real, d.name);
      if (readOnlyHere || protectedWhy(loc, full, realFull) || (entry.kind !== "link" && !canWrite(full))) entry.readOnly = true;
    } catch {}
    entries.push(entry);
  }
  const isDir = (e) => e.kind === "dir" || (e.kind === "link" && e.target === "dir");
  entries.sort((a, b) => (isDir(b) - isDir(a)) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  return { ok: true, entries, truncated: dirents.length > q.maxEntries, readOnly: readOnlyHere };
}
function stat(loc, q) {
  const real = fs.realpathSync(loc.target);
  const st = fs.statSync(real);
  const answer = { ok: true, kind: kindOf(st), size: st.isFile() ? st.size : 0, mtimeMs: st.mtimeMs };
  if (st.isFile() && st.size <= q.maxBytes) answer.etag = tag(fs.readFileSync(real));
  return answer;
}
function read(loc, q) {
  const real = fs.realpathSync(loc.target);
  const st = fs.statSync(real);
  if (!st.isFile()) throw err(C.NOT_A_FILE, "not a file");
  if (st.size > q.maxBytes) throw err(C.TOO_LARGE, "larger than " + mb(q.maxBytes), { size: st.size });
  const buf = fs.readFileSync(real);
  if (buf.length > q.maxBytes) throw err(C.TOO_LARGE, "larger than " + mb(q.maxBytes), { size: buf.length });
  return { ok: true, contentBase64: buf.toString("base64"), size: buf.length, mtimeMs: st.mtimeMs, etag: tag(buf), readOnly: q.readOnly === true || Boolean(protectedWhy(loc)) || !canWrite(real) || !canWrite(path.dirname(real)) };
}
/** A command can change the file while the parent process answers, and the content is written. So look once more, right before the change. */
function refuseNewerFile(target, q) {
  if (q.ifMatch === undefined) return;
  let current = null;
  try {
    const fd = fs.openSync(target, fs.constants.O_RDONLY);
    try { current = tag(fs.readFileSync(fd)); } finally { fs.closeSync(fd); }
  } catch (e) { if (e.code !== "ENOENT") current = undefined; }
  if (current === q.ifMatch) return;
  if (q.ifMatch === null) throw err(C.EXISTS, "a file with this name already exists");
  throw err(C.CONFLICT, current === null ? "the file was deleted since it was read" : "the file changed since it was read", { etag: current });
}
function refuseTakenName(target) {
  try { fs.lstatSync(target); } catch (e) { if (e.code === "ENOENT") return; throw e; }
  throw err(C.EXISTS, "something with that name is already there");
}
function write(loc, q) {
  if (q.readOnly === true) throw err(C.READ_ONLY, "this folder is read-only");
  const why = protectedWhy(loc);
  if (why) throw err(C.READ_ONLY, why);
  if (loc.rel === "") throw err(C.NOT_A_FILE, "the folder itself is not a file");
  const buf = Buffer.from(q.contentBase64 || "", "base64");
  if (buf.length > q.maxBytes) throw err(C.TOO_LARGE, "larger than " + mb(q.maxBytes), { size: buf.length });
  let target = loc.target;
  let mode;
  let exists = false;
  try { fs.lstatSync(loc.target); exists = true; } catch (e) { if (e.code !== "ENOENT") throw e; }
  if (exists) {
    target = fs.realpathSync(loc.target);
    const st = fs.statSync(target);
    if (!st.isFile()) throw err(C.NOT_A_FILE, "not a file");
    if (q.ifMatch === null) throw err(C.EXISTS, "a file with this name already exists");
    if (typeof q.ifMatch === "string") {
      const current = tag(fs.readFileSync(target));
      if (current !== q.ifMatch) throw err(C.CONFLICT, "the file changed since it was read", { etag: current });
    }
    mode = st.mode & 0o7777;
  } else {
    if (typeof q.ifMatch === "string") throw err(C.CONFLICT, "the file was deleted since it was read", { etag: null });
    if (q.createParents) fs.mkdirSync(path.dirname(loc.target), { recursive: true });
  }
  const tmp = path.join(path.dirname(target), "." + path.basename(target) + ".ps-" + process.pid + "-" + Date.now() + ".tmp");
  fs.writeFileSync(tmp, buf, { flag: "wx", mode: mode === undefined ? 0o644 : mode });
  try {
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    refuseNewerFile(target, q);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  const st = fs.statSync(target);
  return { ok: true, etag: tag(buf), size: buf.length, mtimeMs: st.mtimeMs, created: !exists };
}
function mkdir(loc, q) {
  if (q.readOnly === true) throw err(C.READ_ONLY, "this folder is read-only");
  const why = protectedWhy(loc);
  if (why) throw err(C.READ_ONLY, why);
  fs.mkdirSync(loc.target);
  return { ok: true };
}
function remove(loc, q) {
  if (q.readOnly === true) throw err(C.READ_ONLY, "this folder is read-only");
  const why = protectedWhy(loc);
  if (why) throw err(C.READ_ONLY, why);
  if (loc.rel === "") throw err(C.PATH_INVALID, "the folder itself cannot be deleted here");
  const l = fs.lstatSync(loc.target);
  if (l.isDirectory()) {
    if (q.recursive) fs.rmSync(loc.target, { recursive: true });
    else fs.rmdirSync(loc.target);
  } else fs.unlinkSync(loc.target);
  return { ok: true };
}
function move(q) {
  if (q.readOnly === true || q.toReadOnly === true) throw err(C.READ_ONLY, "this folder is read-only");
  const from = locate(q.base, q.rootPath, q.path, q);
  const to = locate(q.toBase, q.toRootPath, q.toPath, { ...q, rootPath: q.toRootPath });
  const why = protectedWhy(from) || protectedWhy(to);
  if (why) throw err(C.READ_ONLY, why);
  if (from.rel === "") throw err(C.PATH_INVALID, "the folder itself cannot be moved here");
  if (to.rel === "") throw err(C.PATH_INVALID, "give the new name, not the folder");
  fs.lstatSync(from.target);
  if (inside(to.target, from.target)) throw err(C.PATH_INVALID, "a folder cannot move into itself");
  refuseTakenName(to.target);
  const partOut = sandboxPart(from.real);
  const copies = q.copy === true || (partOut !== "" && partOut !== sandboxPart(to.real));
  try {
    if (copies) throw Object.assign(new Error("it is copied"), { code: "EXDEV" });
    fs.renameSync(from.target, to.target);
  }
  catch (e) {
    if (e.code !== "EXDEV") throw e;
    // Another root: copy, then remove. Bounded like a folder zip, and
    // copied under a hidden name first, so a failure leaves no half copy
    // under the new name.
    const versionText = (l) => [l.ino, l.size, l.mtimeNs].join(" ");
    const measure = () => {
      let total = 0;
      const versions = new Map();
      const walk = (p) => {
        const l = fs.lstatSync(p, { bigint: true });
        if (l.isSymbolicLink() ? copies : !l.isDirectory() && !l.isFile()) throw l.isSymbolicLink() ? copyRefusesLink(path.basename(p)) : copyRefusesSpecial(path.basename(p));
        versions.set(p, l.isDirectory() ? "folder" : versionText(l));
        if (l.isDirectory()) { for (const name of fs.readdirSync(p)) walk(path.join(p, name)); return; }
        total += Number(l.size);
        if (copies && total > q.maxBytes) throw copyTooLarge(q.maxBytes);
        if (total > q.maxBytes) throw err(C.TOO_LARGE, "moving to another root copies the files; the limit is " + mb(q.maxBytes) + " in all");
      };
      walk(from.target);
      return versions;
    };
    const copied = measure();
    const removeCopied = (p) => {
      try {
        const l = fs.lstatSync(p, { bigint: true });
        if (copied.get(p) !== (l.isDirectory() ? "folder" : versionText(l))) return false;
        if (!l.isDirectory()) { fs.unlinkSync(p); return true; }
        let all = true;
        for (const name of fs.readdirSync(p)) all = removeCopied(path.join(p, name)) && all;
        if (all) fs.rmdirSync(p);
        return all;
      } catch (e2) {
        if (e2.code === "ENOENT") return true;
        if (e2.code === "ENOTEMPTY" || e2.code === "EEXIST" || e2.code === "ENOTDIR") return false;
        throw e2;
      }
    };
    const tmp = path.join(path.dirname(to.target), copyName());
    refuseTakenName(tmp);
    try {
      // verbatimSymlinks: a relative link stays relative. Without it, a link
      // becomes an absolute path into the source, which is deleted next.
      fs.cpSync(from.target, tmp, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
      if (!sameVersions(measure(), copied)) throw copyChanged();
      refuseTakenName(to.target);
      fs.renameSync(tmp, to.target);
    } catch (e2) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      throw e2;
    }
    if (!removeCopied(from.target)) throw copyLeftSome();
  }
  return { ok: true };
}
function zip(loc, q) {
  const fflate = require(q.fflatePath);
  const files = {};
  let total = 0, count = 0, gitSkipped = false;
  // Unix modes (os 3) keep a script executable after unzip.
  const addFile = (full, name, l) => {
    total += l.size;
    if (total > q.maxBytes) throw err(C.TOO_LARGE, "the files are larger than " + mb(q.maxBytes) + " in all");
    files[name] = [new Uint8Array(fs.readFileSync(full)), { mtime: l.mtime, os: 3, attrs: l.mode * 65536 }];
    count++;
  };
  const answer = (out) => ({ ok: true, contentBase64: Buffer.from(out).toString("base64"), size: out.length, files: count, ...(gitSkipped ? { skipped: [".git"] } : {}) });
  // Several paths in one folder (a selection): each at its own name.
  if (Array.isArray(q.paths)) {
    for (const rel of q.paths) {
      const one = locate(q.base, q.rootPath, rel, q);
      if (protectedWhy(one)) { if (String(rel).split("/").some((part) => part.toLowerCase() === ".git")) gitSkipped = true; continue; }
      const l = fs.lstatSync(one.target);
      if (l.isSymbolicLink()) continue;
      const name = path.relative(loc.realBase, one.target).split(path.sep).join("/");
      if (l.isDirectory()) { files[name] = {}; walkInto(one.target, name + "/"); }
      else if (l.isFile()) addFile(one.target, name, l);
    }
    return answer(fflate.zipSync(files, { level: 6 }));
  }
  if (!fs.statSync(loc.target).isDirectory()) throw err(C.NOT_A_FOLDER, "not a folder");
  walkInto(loc.target, "");
  return answer(fflate.zipSync(files, { level: 6 }));
  function walkInto(dir, prefix) { walk(dir, prefix); }
  function walk(dir, prefix) {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name === ".git" && q.skipGit) { gitSkipped = true; continue; }
      if (d.name === ".pilotswarm-export" && dir === loc.realRoot) continue;
      const full = path.join(dir, d.name);
      const l = fs.lstatSync(full);
      if (l.isSymbolicLink()) continue;
      // A folder entry: fflate adds the trailing slash itself.
      if (l.isDirectory()) { files[prefix + d.name] = {}; walk(full, prefix + d.name + "/"); continue; }
      if (!l.isFile()) continue;
      addFile(full, prefix + d.name, l);
    }
  }
}
// Git repositories inside the folder (a folder that holds ".git", a folder
// or a file), breadth first, up to maxDepth levels down. A repository's own
// folders are not searched (no repositories inside repositories), nor are
// links, ".git" or node_modules.
function repos(loc, q) {
  if (!fs.statSync(loc.target).isDirectory()) throw err(C.NOT_A_FOLDER, "not a folder");
  const found = [];
  let visited = 0, truncated = false;
  const queue = [{ rel: "", depth: 0 }];
  while (queue.length) {
    const { rel, depth } = queue.shift();
    let dirents;
    try { dirents = fs.readdirSync(path.join(loc.target, rel), { withFileTypes: true }); } catch { continue; }
    if (rel && dirents.some((d) => d.name === ".git" && (d.isDirectory() || d.isFile()))) {
      found.push(rel);
      if (found.length >= q.maxResults) { truncated = true; break; }
      continue;
    }
    if (depth >= q.maxDepth) continue;
    for (const d of dirents) {
      if (++visited > q.maxVisited) { truncated = true; queue.length = 0; break; }
      if (!d.isDirectory() || d.name === ".git" || d.name === "node_modules") continue;
      queue.push({ rel: rel ? rel + "/" + d.name : d.name, depth: depth + 1 });
    }
  }
  return { ok: true, repos: found.sort(), truncated };
}
// Files and folders whose name holds the words, in any case, breadth first.
// A word with a "/" matches the path. Best first: the whole name, then the
// start of the name, then anywhere; nearer the top first.
function find(loc, q) {
  if (!fs.statSync(loc.target).isDirectory()) throw err(C.NOT_A_FOLDER, "not a folder");
  const transient = compileTransientMatchers(q.transientEntryPatterns);
  const words = String(q.query || "").toLowerCase().split(/\\s+/).filter(Boolean);
  if (!words.length) return { ok: true, matches: [], truncated: false };
  const found = [];
  let visited = 0, truncated = false;
  const queue = [""];
  while (queue.length) {
    const rel = queue.shift();
    let dirents;
    try { dirents = fs.readdirSync(path.join(loc.target, rel), { withFileTypes: true }); } catch { continue; }
    for (const d of dirents) {
      if (isTransientName(d.name, transient)) continue;
      if (++visited > q.maxVisited) { truncated = true; queue.length = 0; break; }
      const childRel = rel ? rel + "/" + d.name : d.name;
      const isDir = d.isDirectory();
      if (isDir && d.name !== ".git") queue.push(childRel);
      const name = d.name.toLowerCase();
      const hay = childRel.toLowerCase();
      if (!words.every((w) => (w.includes("/") ? hay : name).includes(w))) continue;
      const first = words[0];
      const rank = name === first ? 0 : name.startsWith(first) ? 1 : 2;
      found.push({ path: childRel, kind: isDir ? "dir" : d.isFile() ? "file" : d.isSymbolicLink() ? "link" : "other", rank, depth: childRel.split("/").length });
    }
  }
  found.sort((a, b) => a.rank - b.rank || a.depth - b.depth || a.path.localeCompare(b.path));
  const matches = found.slice(0, q.maxResults).map(({ path, kind }) => ({ path, kind }));
  return { ok: true, matches, truncated: truncated || found.length > q.maxResults };
}
`;

/** The child's script on this host, exported for tests that run it with a stubbed fs. */
export const FILES_SCRIPT = process.platform === "linux" ? CONFINED_FILES_SCRIPT : PORTABLE_FILES_SCRIPT;

/**
 * A turn to run one file call of this kind; the result frees it. A freed
 * turn goes straight to the next caller waiting. A caller that waits longer
 * than `waitMs` fails with WORKSPACE_FILES_BUSY. Exported for tests.
 */
export async function acquireFileCallSlot(op: string, waitMs = DEFAULT_FILE_CALL_WAIT_MS): Promise<() => void> {
    const lane = FILE_CALL_LANES[WHOLE_FILE_OPS.has(op) ? "whole" : op === SANDBOX_LOOK_OP ? "sandbox" : "light"];
    if (lane.running < lane.max) lane.running++;
    else {
        await new Promise<void>((resolve, reject) => {
            const take = () => { clearTimeout(timer); resolve(); };
            const timer = setTimeout(() => {
                const at = lane.waiting.indexOf(take);
                if (at >= 0) lane.waiting.splice(at, 1);
                reject(fileError(C.BUSY, "too many file calls are running here; try again in a moment"));
            }, waitMs);
            lane.waiting.push(take);
        });
    }
    let freed = false;
    return () => {
        if (freed) return;
        freed = true;
        const next = lane.waiting.shift();
        if (next) next();
        else lane.running--;
    };
}

let fflatePath: string | undefined;
function resolveFflate(): string {
    fflatePath ??= createRequire(import.meta.url).resolve("fflate");
    return fflatePath;
}

/** Runs one file call in a child process. Rejects with an error that has `code` and `status`. */
export async function runWorkspaceFileCall(
    request: Record<string, unknown>,
    config: WorkspaceFilesConfig,
    options?: {
        /**
         * Commit fence called AFTER the temporary file is written and
         * IMMEDIATELY BEFORE `renameSync`. If it throws, the child unlinks the
         * temporary file and rejects without renaming. For a delete and a new
         * folder it is called before they change anything.
         */
        beforeCommit?: () => Promise<void>;
        /** Another program for the process, which speaks as FILES_SCRIPT does (managed-file-write.ts). */
        script?: string;
    },
): Promise<any> {
    const maxBytes = config.maxBytes ?? DEFAULT_WORKSPACE_FILE_MAX_BYTES;
    const timeoutMs = config.timeoutMs ?? DEFAULT_WORKSPACE_FILE_TIMEOUT_MS;
    const useFence = typeof options?.beforeCommit === "function";
    const payload = JSON.stringify({
        ...request,
        codes: WORKSPACE_FILE_ERROR_CODES,
        requireMarker: config.requireMarker !== false,
        maxBytes,
        maxEntries: config.maxEntries ?? MAX_WORKSPACE_DIR_ENTRIES,
        ...(useFence ? { commitFence: true } : {}),
        ...(request.op === "zip" ? { fflatePath: resolveFflate(), skipGit: true } : {}),
        ...(request.op === "find" ? { maxVisited: 50_000, maxResults: 200 } : {}),
        ...(request.op === "repos" ? { maxVisited: 5_000, maxResults: 50, maxDepth: 3 } : {}),
    });
    // Base64 grows content by a third; leave room for the rest of the answer.
    const maxAnswerBytes = Math.ceil(maxBytes * 1.4) + 4 * 1024 * 1024;
    const release = await acquireFileCallSlot(String(request.op ?? ""), config.queueWaitMs ?? DEFAULT_FILE_CALL_WAIT_MS);
    try {
        return await new Promise((resolve, reject) => {
            let child: ReturnType<typeof spawn>;
            try {
                const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
                if (useFence) env.PS_COMMIT_FENCE = "1";
                child = spawn(process.execPath, ["-e", options?.script ?? FILES_SCRIPT], { stdio: ["pipe", "pipe", "ignore"], env });
            } catch (error: any) {
                reject(fileError(C.IO, `could not start the file call (${error?.message ?? error})`, { writerEndedConfirmed: true }));
                return;
            }
            const chunks: Buffer[] = [];
            let fenceLineBuf = "";
            let size = 0;
            let done = false;
            let childExited = false;
            let resolveChildExit!: () => void;
            const childExitPromise = new Promise<void>((res) => { resolveChildExit = res; });
            const markChildExited = () => {
                if (childExited) return;
                childExited = true;
                resolveChildExit();
            };
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla EndSave
            // Wait strictly for child 'close' (stdio closed + process exited) before confirming exit.
            child.once("close", markChildExited);

            const killAndConfirmExit = (code: string, message: string) => {
                try { child.stdin?.destroy(); } catch {}
                try { child.kill("SIGKILL"); } catch {}
                const waitMs = 500;
                const waitOutcome = childExited
                    ? Promise.resolve(true)
                    : Promise.race<boolean>([
                        childExitPromise.then(() => true),
                        new Promise<boolean>((res) => {
                            const t = setTimeout(() => res(childExited), waitMs);
                            t.unref?.();
                        }),
                    ]);
                void waitOutcome.then((exited) => {
                    if (exited || childExited) {
                        reject(fileError(code, message, { writerEndedConfirmed: true }));
                        return;
                    }
                    // Child has not exited yet (e.g. hung I/O); keep attempting SIGKILL
                    // and resolve `waitForChildExit` only once the kernel actually reaps it.
                    const retryKill = setInterval(() => {
                        if (childExited) {
                            clearInterval(retryKill);
                            return;
                        }
                        try { child.kill("SIGKILL"); } catch {}
                    }, 500);
                    retryKill.unref?.();
                    void childExitPromise.then(() => clearInterval(retryKill));
                    reject(fileError(code, message, {
                        writerEndedConfirmed: false,
                        waitForChildExit: childExitPromise,
                    }));
                });
            };

            const finish = (fn: () => void) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                fn();
            };
            const timer = setTimeout(() => finish(() => {
                killAndConfirmExit(C.TIMEOUT, `the folder did not answer within ${Math.round(timeoutMs / 1000)} s`);
            }), timeoutMs);
            child.stdout?.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > maxAnswerBytes) {
                    finish(() => {
                        killAndConfirmExit(C.TOO_LARGE, "the answer is too large");
                    });
                    return;
                }
                if (!useFence) {
                    chunks.push(chunk);
                    return;
                }
                fenceLineBuf += chunk.toString("utf8");
                let nl = fenceLineBuf.indexOf("\n");
                while (nl >= 0) {
                    const line = fenceLineBuf.slice(0, nl);
                    fenceLineBuf = fenceLineBuf.slice(nl + 1);
                    let msg: any = null;
                    try { msg = JSON.parse(line); } catch { msg = null; }
                    if (msg && msg.__psCommitFence === true) {
                        Promise.resolve()
                            .then(() => options!.beforeCommit!())
                            .then(
                                () => {
                                    if (!done && child.stdin && !child.stdin.destroyed) {
                                        child.stdin.write(JSON.stringify({ allow: true }) + "\n");
                                    }
                                },
                                (fenceErr: any) => {
                                    if (!done && child.stdin && !child.stdin.destroyed) {
                                        child.stdin.write(JSON.stringify({
                                            allow: false,
                                            code: typeof fenceErr?.code === "string" ? fenceErr.code : "WORKSPACE_BUSY",
                                            message: fenceErr?.message || "Writer lease lost before commit.",
                                        }) + "\n");
                                    }
                                },
                            );
                    } else if (line.length > 0) {
                        chunks.push(Buffer.from(line, "utf8"));
                    }
                    nl = fenceLineBuf.indexOf("\n");
                }
            });
            child.on("error", (error) => {
                markChildExited();
                finish(() => reject(fileError(C.IO, `the file call failed (${error.message})`, { writerEndedConfirmed: true })));
            });
            child.on("close", () => {
                markChildExited();
                finish(() => {
                    if (useFence && fenceLineBuf.trim().length > 0) {
                        chunks.push(Buffer.from(fenceLineBuf.trim(), "utf8"));
                    }
                    let parsed: any;
                    try {
                        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                    } catch {
                        reject(fileError(C.IO, "the file call gave no answer", { writerEndedConfirmed: true }));
                        return;
                    }
                    if (parsed?.ok === true) {
                        delete parsed.ok;
                        resolve(parsed);
                    } else {
                        const extra: Record<string, unknown> = { writerEndedConfirmed: true };
                        if (parsed && "etag" in parsed) extra.etag = parsed.etag;
                        if (parsed && "size" in parsed) extra.size = parsed.size;
                        if (parsed?.commitFenceRejected === true) extra.commitFenceRejected = true;
                        if (parsed?.unchanged === true) extra.unchanged = true;
                        const errCode = String(parsed?.code ?? C.IO);
                        const err = fileError(errCode, String(parsed?.message ?? "the file call failed"), extra);
                        if (errCode === "WORKSPACE_BUSY") (err as any).status = 409;
                        reject(err);
                    }
                });
            });
            child.stdin?.on("error", () => { /* the child exited early; its answer says why */ });
            if (useFence) {
                child.stdin?.write(payload + "\n");
            } else {
                child.stdin?.end(payload);
            }
        });
    } finally {
        release();
    }
}

/** The config from settings: `name=path` pairs, comma-separated; the limit in MB. */
export function workspaceFilesConfigFromEnv(env: Record<string, string | undefined> = process.env): WorkspaceFilesConfig | null {
    const raw = String(env.PORTAL_WORKSPACE_ROOTS ?? "").trim();
    if (!raw) return null;
    const roots: Array<{ name: string; path: string }> = [];
    for (const pair of raw.split(",")) {
        const text = pair.trim();
        if (!text) continue;
        const at = text.indexOf("=");
        const name = at > 0 ? text.slice(0, at).trim() : "";
        const rootPath = at > 0 ? text.slice(at + 1).trim() : "";
        if (!name || !rootPath.startsWith("/")) throw new Error(`PORTAL_WORKSPACE_ROOTS: "${text}" must be name=/absolute/path`);
        roots.push({ name, path: rootPath });
    }
    const limitMb = Number(env.PORTAL_WORKSPACE_MAX_FILE_MB ?? "");
    const marker = String(env.PORTAL_WORKSPACE_REQUIRE_MARKER ?? "").trim().toLowerCase();
    return {
        roots,
        ...(Number.isFinite(limitMb) && limitMb > 0 ? { maxBytes: Math.round(limitMb * 1024 * 1024) } : {}),
        ...(["false", "0", "no", "off"].includes(marker) ? { requireMarker: false } : {}),
    };
}
