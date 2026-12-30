/**
 * The own folders of a sandbox (`ToolsSandboxProfile.ownFolders`) in the Workspace tab: files that are only in the sandbox, for
 * example a clone on its disk. People look at them, and nobody changes them here.
 *
 * The provider only fetches (`ToolsSandboxProvider.files`). The rules are here, the same for each provider: the path, the limits,
 * the time, and that a look never starts a sandbox. The caller checks who may look, and that the sandbox runs. A look is no
 * command: it is not recorded, so it takes no lease and does not keep the sandbox awake.
 */
import { CANVAS_WS_ERROR_CODES } from "./canvas-workspace.js";
import { raceWithTimeoutAndSignal } from "./null-tools-sandbox.js";
import type { ToolsSandboxBinding, ToolsSandboxFileProblem, ToolsSandboxFiles, ToolsSandboxOwnFolder } from "./tools-sandbox.js";
import {
    DEFAULT_WORKSPACE_FILE_MAX_BYTES, DEFAULT_WORKSPACE_FILE_TIMEOUT_MS, MAX_WORKSPACE_DIR_ENTRIES, WORKSPACE_FILE_ERROR_CODES,
    checkWorkspaceFilePath, workspaceFileError,
} from "./workspace-files.js";
import { workspaceGit } from "./workspace-git.js";

const C = WORKSPACE_FILE_ERROR_CODES;
/** Repositories are looked for in the folder and in the folders inside it. Each of these is one more call. */
const MAX_SEARCHED_FOLDERS = 50;
const SEARCHED_AT_ONCE = 8;

export const SANDBOX_ASLEEP_MESSAGE = "The sandbox sleeps. Its files are kept, and you see them again when it runs.";
export const SANDBOX_STARTING_MESSAGE = "The sandbox is starting.";
/** For a folder whose files are only in the sandbox (ToolsSandboxFiles.workspaceRoots). */
export const SANDBOX_SESSION_OVER_MESSAGE = "The session is over, so its sandbox does not start again and its files do not show here. Look for its commits in the shared clone.";

export const ownFolderId = (name: string): string => `sandbox:${name}`;

export interface SandboxFolder {
    readonly files: ToolsSandboxFiles;
    readonly binding: ToolsSandboxBinding;
    readonly folder: ToolsSandboxOwnFolder;
    /** The clone that `folder` is in, when it is not the top of it. Only its `.git` is looked for there. */
    readonly checkout?: ToolsSandboxOwnFolder;
}

export interface SandboxFileLimits {
    readonly maxBytes?: number;
    /** The end of the whole request, however many calls it needs. Without it, `timeoutMs` from now. */
    readonly endsAt?: number;
    readonly timeoutMs?: number;
    readonly maxEntries?: number;
}

const PROBLEMS: Record<ToolsSandboxFileProblem["problem"], () => Error> = {
    not_found: () => workspaceFileError(C.NOT_FOUND, "not found"),
    not_a_file: () => workspaceFileError(C.NOT_A_FILE, "not a file"),
    not_a_folder: () => workspaceFileError(C.NOT_A_FOLDER, "not a folder"),
    bad_name: () => workspaceFileError(C.IO, "this folder has a file name that cannot be shown. Ask the agent to rename it"),
    link: () => workspaceFileError(C.OUTSIDE, "this is a link, or it is behind one. Links in a sandbox are not followed"),
    too_large: () => workspaceFileError(C.TOO_LARGE, "the file is too large to show"),
    changing: () => workspaceFileError(C.BUSY, "the file changes at the moment; try again"),
    not_running: () => workspaceFileError(C.ASLEEP, SANDBOX_ASLEEP_MESSAGE),
    not_supported: () => workspaceFileError(C.DISABLED, "this sandbox cannot show its files"),
};

/** The answer, or the error that the problem in it stands for. */
function answerOf<T extends object>(answer: T | ToolsSandboxFileProblem): T {
    const problem = (answer as Partial<ToolsSandboxFileProblem>)?.problem;
    if (problem !== undefined) throw (Object.hasOwn(PROBLEMS, problem) ? PROBLEMS[problem] : PROBLEMS.not_supported)();
    return answer as T;
}

/** A path in the folder. "." and ".." never reach the provider. */
function checkPath(value: unknown): string {
    const parts = checkWorkspaceFilePath(value).split("/").filter((part) => part !== "" && part !== ".");
    if (parts.includes("..")) throw workspaceFileError(C.OUTSIDE, "the path leads out of the folder");
    return parts.join("/");
}

const isName = (name: unknown): name is string => typeof name === "string" && name !== "" && name !== "." && name !== ".." && !/[/\0]/.test(name);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const KINDS: Readonly<Record<string, "file" | "dir" | "link">> = { file: "file", folder: "dir", link: "link" };
const kindOf = (kind: unknown) => (typeof kind === "string" && Object.hasOwn(KINDS, kind) ? KINDS[kind] : "other");
/** Not of the content, because a look at the time must not read the file. */
const tagOf = (size: number, modifiedAt: number): string => `sandbox-${size}-${Math.trunc(modifiedAt)}`;

export class SandboxFolderReader {
    private readonly _maxBytes: number;
    private readonly _endsAt: number;
    private readonly _maxEntries: number;

    constructor(private readonly _at: SandboxFolder, limits: SandboxFileLimits = {}, readonly signal?: AbortSignal) {
        this._maxBytes = Math.min(limits.maxBytes ?? DEFAULT_WORKSPACE_FILE_MAX_BYTES, DEFAULT_WORKSPACE_FILE_MAX_BYTES);
        this._endsAt = limits.endsAt ?? Date.now() + (limits.timeoutMs ?? DEFAULT_WORKSPACE_FILE_TIMEOUT_MS);
        this._maxEntries = limits.maxEntries ?? MAX_WORKSPACE_DIR_ENTRIES;
    }

    /** The same sandbox, but another folder in it. It ends with this reader's signal too. */
    in(folder: ToolsSandboxOwnFolder, limits: SandboxFileLimits, signal: AbortSignal): SandboxFolderReader {
        const { files, binding } = this._at;
        return new SandboxFolderReader({ files, binding, folder }, limits, this.signal ? AbortSignal.any([this.signal, signal]) : signal);
    }

    /** One question to the provider, with an end also when it does not listen to the signal. */
    private async _ask<T extends object>(ask: (at: { binding: ToolsSandboxBinding; folder: ToolsSandboxOwnFolder; signal: AbortSignal }) => Promise<T | ToolsSandboxFileProblem>): Promise<T> {
        const { binding, folder } = this._at;
        const tooLate = () => workspaceFileError(C.TIMEOUT, "the sandbox gave no answer in time");
        const timeoutMs = this._endsAt - Date.now();
        if (timeoutMs <= 0) throw tooLate();
        return answerOf(await raceWithTimeoutAndSignal((signal) => ask({ binding, folder, signal }), {
            timeoutMs,
            ...(this.signal ? { signal: this.signal } : {}),
            makeTimeoutError: tooLate,
        }));
    }

    /** Folders first, and not cut yet. */
    private async _entries(path: string) {
        const { entries } = await this._ask((at) => this._at.files.list({ ...at, path }));
        const all = (Array.isArray(entries) ? entries : []).filter((one) => isName(one?.name)).map((one) => ({
            name: one.name, kind: kindOf(one.kind), size: one.kind === "file" ? count(one.size) : 0, mtimeMs: count(one.modifiedAt), readOnly: true,
        }));
        all.sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
        return all;
    }

    async list(path: string) {
        const all = await this._entries(path);
        return { ok: true, entries: all.slice(0, this._maxEntries), truncated: all.length > this._maxEntries, readOnly: true };
    }

    async stat(path: string) {
        const { kind, size, modifiedAt } = await this._ask((at) => this._at.files.stat({ ...at, path }));
        const isFile = kind === "file";
        return {
            ok: true, kind: kindOf(kind), size: isFile ? count(size) : 0, mtimeMs: count(modifiedAt), readOnly: true,
            ...(isFile ? { etag: tagOf(count(size), count(modifiedAt)) } : {}),
        };
    }

    /** The content of a file, with all checks of an answer. */
    async bytes(value: unknown): Promise<{ bytes: Uint8Array; modifiedAt: unknown }> {
        const path = checkPath(value);
        if (!path) throw PROBLEMS.not_a_file();
        const { bytes, modifiedAt } = await this._ask((at) => this._at.files.read({ ...at, path, maxBytes: this._maxBytes }));
        if (!(bytes instanceof Uint8Array)) throw PROBLEMS.not_supported();
        if (bytes.length > this._maxBytes) throw PROBLEMS.too_large();
        return { bytes, modifiedAt };
    }

    async read(path: string) {
        const { bytes, modifiedAt } = await this.bytes(path);
        return {
            ok: true, contentBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"), size: bytes.length,
            mtimeMs: count(modifiedAt), etag: tagOf(bytes.length, count(modifiedAt)), readOnly: true,
        };
    }

    private async _isRepository(path: string): Promise<boolean> {
        const has = async (look: () => Promise<{ kind: unknown }>) => {
            try {
                return ["file", "folder"].includes(String((await look()).kind));
            } catch (error: any) {
                if ([C.NOT_FOUND, C.NOT_A_FOLDER, C.OUTSIDE].includes(error?.code)) return false;
                throw error;
            }
        };
        const { files, checkout } = this._at;
        if (await has(() => this._ask((at) => files.stat({ ...at, path: path ? `${path}/.git` : ".git" })))) return true;
        return path === "" && checkout !== undefined && await has(() => this._ask((at) => files.stat({ ...at, folder: checkout, path: ".git" })));
    }

    /** The repositories: the folder itself, or else the folders directly inside it. One list, and one call for each of these. */
    async repos(): Promise<{ top: boolean; repos: string[]; truncated: boolean }> {
        const entries = await this._entries("");
        if (entries.some(({ name, kind }) => name === ".git" && (kind === "dir" || kind === "file")) || (this._at.checkout && await this._isRepository(""))) return { top: true, repos: [], truncated: false };
        const folders = entries.filter(({ kind, name }) => kind === "dir" && name !== "node_modules").map(({ name }) => name);
        const searched = folders.slice(0, MAX_SEARCHED_FOLDERS), found: string[] = [];
        for (let from = 0; from < searched.length; from += SEARCHED_AT_ONCE) {
            const some = searched.slice(from, from + SEARCHED_AT_ONCE);
            const answers = await Promise.all(some.map((name) => this._isRepository(name)));
            found.push(...some.filter((_, index) => answers[index]));
        }
        return { top: false, repos: found.sort(), truncated: folders.length > searched.length };
    }

    async git(call: Record<string, unknown>): Promise<Record<string, any>> {
        const git = this._at.files.git?.bind(this._at.files);
        if (call.what === "repos") return git ? await this.repos() : { top: false, repos: [], truncated: false };
        if (!git) return { repo: false, enabled: false };
        const repo = checkPath(call.repo);
        if (!await this._isRepository(repo)) return { repo: false };
        return await workspaceGit(async (args, maxOutputBytes) => {
            const ran = await this._ask((at) => git({ ...at, path: repo, args, ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }) }));
            // The program in the sandbox refuses a repository whose settings could run something.
            if (ran.refused !== undefined) throw Object.assign(new Error(String(ran.refused)), { code: CANVAS_WS_ERROR_CODES.DENIED });
            return ran;
        }, call);
    }

    /** One call of the Workspace tab. */
    async call(call: Record<string, unknown>): Promise<Record<string, any>> {
        if (call.op === "list") return await this.list(checkPath(call.path));
        if (call.op === "stat") return await this.stat(checkPath(call.path));
        if (call.op === "read") return await this.read(checkPath(call.path));
        if (call.op === "zip" || call.op === "find") throw workspaceFileError(C.DISABLED, "a folder of a sandbox cannot be searched or downloaded as a whole");
        throw workspaceFileError(C.READ_ONLY, "this folder is in the sandbox, and only its agent changes it");
    }
}
