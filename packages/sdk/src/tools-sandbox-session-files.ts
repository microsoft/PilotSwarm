/**
 * The files of a session that are only in its sandbox: a clone on the disk of the sandbox, and the own folders of its profile.
 *
 * The folder at the same path on this host is another one, where nobody works: an older version of the clone, or nothing. So for
 * such a path the file of this host is never used, also not when the sandbox or its provider gives no answer. Everything on this
 * host that needs the agent's version of a file asks here: artifacts, skills and agents loaded by path.
 */
import path from "node:path";
import { raceWithTimeoutAndSignal } from "./null-tools-sandbox.js";
import { SandboxFolderReader } from "./tools-sandbox-files.js";
import type { ToolsSandboxAuthoritySandboxRow, ToolsSandboxAuthorityStore } from "./tools-sandbox-journal.js";
import { validateToolsSandboxProfile, type ToolsSandboxFiles, type ToolsSandboxOwnFolder, type ToolsSandboxProvider, type ToolsSandboxWorkspace } from "./tools-sandbox.js";
import { translateWindowsSandboxPathForWorker } from "./tools-sandbox-windows-path.js";
import { DEFAULT_WORKSPACE_FILE_MAX_BYTES, WORKSPACE_FILE_ERROR_CODES as C, workspaceFileError } from "./workspace-files.js";

const PROFILES_TIMEOUT_MS = 10_000;
/** A large file over the network. The provider has its own limits, and says "too_large". */
const READ_TIMEOUT_MS = 120_000;
/** So long the start of a turn waits for the sandbox: for its start and all looks together. */
const TURN_START_TIMEOUT_MS = 60_000;

/** A folder of the session. */
export interface SandboxSessionFolder extends ToolsSandboxOwnFolder {
    /** Its files are on the disk of the sandbox. */
    readonly inSandbox: boolean;
    /** Its name in the workspace of the sandbox. Without it, each start of the sandbox has the folder. */
    readonly mountedAs?: string;
    /** The clone that it is in. The sandbox has all of it, also when this folder is only a part of it. */
    readonly clone?: { readonly root: string; readonly rootPath: string; readonly path: string };
}

/** A path that is only in the sandbox. */
export interface SandboxPlace {
    readonly folder: SandboxSessionFolder;
    /** Below the folder, and "" for the folder itself. */
    readonly path: string;
    /** The complete path. */
    readonly file: string;
}

type Look<T> = (reader: SandboxFolderReader, path: string) => Promise<T>;
interface Caller { readonly signal?: AbortSignal; readonly workflowStep?: string }
interface Limits { readonly maxBytes?: number; readonly timeoutMs?: number }

/** What the start of a turn uses: the files of this host, those of the sandbox, or none, for this reason. */
export type SandboxTurnStart<T> = { readonly from: "host" } | { readonly from: "sandbox"; readonly value: T } | { readonly from: "nowhere"; readonly reason: string };

export class SandboxSessionFiles {
    private _ownFolders: readonly SandboxSessionFolder[] | undefined;
    /** One question for all who ask at the same time. After an error, the next one asks again. */
    private _asked: Promise<readonly SandboxSessionFolder[]> | undefined;
    private _turnStart: Promise<void> | undefined;
    private _turnStartEndsAt: number | undefined;

    constructor(private readonly _session: {
        readonly sessionId: string;
        readonly lifetimeId: string;
        readonly sandboxId: string;
        readonly sandboxOs: "linux" | "windows";
        readonly profileId: string;
        readonly provider: Pick<ToolsSandboxProvider, "listProfiles"> & { readonly files: ToolsSandboxFiles };
        readonly authority: Pick<ToolsSandboxAuthorityStore, "requireSessionSandboxBinding" | "getToolsSandbox">;
        readonly folders: readonly SandboxSessionFolder[];
        /** The folders that a start gives the sandbox. */
        readonly workspace: ToolsSandboxWorkspace | null;
        /** Starts the sandbox, or joins a start. It refuses when the session or its sandbox is another one. */
        readonly start: (caller: Caller) => Promise<void>;
    }) {}

    /**
     * Null: this host has the folder too, or the path is in no folder. The deepest folder decides. A path in a folder of the session
     * asks the provider nothing, so without its answer a mounted folder works as ever. An own folder is never inside a mounted one.
     */
    async place(candidate: string): Promise<SandboxPlace | null> {
        if (typeof candidate !== "string" || candidate.includes("\0")) return null;
        const deepest = (folders: readonly SandboxSessionFolder[]) => folders
            .flatMap((folder) => { const file = this._pathIn(candidate, folder.path); return file === null ? [] : [{ folder, path: path.relative(folder.path, file), file }]; })
            .sort((a, b) => b.folder.path.length - a.folder.path.length)[0];
        const found = deepest(this._session.folders)
            ?? deepest(this._ownFolders ??= await (this._asked ??= this._askOwnFolders().finally(() => { this._asked = undefined; })));
        return found?.folder.inSandbox ? found : null;
    }

    /** A folder below the top of a clone that the session has in the sandbox, for a folder on a workspace root. */
    belowClone(root: string, folderOnRoot: string): { readonly place: SandboxPlace; readonly rootPath: string } | null {
        for (const folder of this._session.folders) {
            const { inSandbox, clone } = folder;
            if (!inSandbox || clone?.root !== root) continue;
            const file = path.resolve(clone.rootPath, folderOnRoot);
            if (file.startsWith(`${clone.path}/`)) return { place: { folder: { ...folder, path: clone.path }, path: path.relative(clone.path, file), file }, rootPath: clone.rootPath };
        }
        return null;
    }

    /** Looks at a place, and wakes a sandbox that sleeps. */
    async look<T>(place: SandboxPlace, look: Look<T>, caller: Caller & Limits = {}): Promise<T> {
        let found = await this._lookOnce(place, look, caller);
        if (!found) {
            await this._session.start({ ...(caller.signal ? { signal: caller.signal } : {}), ...(caller.workflowStep ? { workflowStep: caller.workflowStep } : {}) });
            found = await this._lookOnce(place, look, caller);
        }
        if (!found) throw workspaceFileError(C.ASLEEP, `The sandbox stopped again before ${place.file} was read. Try again.`);
        return found.value;
    }

    /**
     * The agent's version of a path at the start of a turn. One that sleeps wakes, once in a turn for all who ask, and all of it
     * together has one limit. A sandbox that has not got this folder yet gets it from this host, so the version of this host counts
     * then. `isFromSandbox`: the file was read in the sandbox before, so that holds only for a sandbox that never started.
     */
    async atTurnStart<T>(candidate: string, look: Look<T>, { maxBytes, isFromSandbox = false }: { readonly maxBytes?: number; readonly isFromSandbox?: boolean } = {}): Promise<SandboxTurnStart<T>> {
        this._turnStartEndsAt ??= Date.now() + TURN_START_TIMEOUT_MS;
        const timeoutMs = Math.max(1, this._turnStartEndsAt - Date.now());
        try {
            return await raceWithTimeoutAndSignal<SandboxTurnStart<T>>(async (signal) => {
                const place = await this.place(candidate);
                if (!place) return { from: "host" };
                const { hasFolder, neverStarted, binding } = await this._now(place.folder);
                if (isFromSandbox ? neverStarted : !hasFolder) return { from: "host" };
                const read = () => this._lookOnce(place, look, { signal, timeoutMs, ...(maxBytes ? { maxBytes } : {}) });
                // It can also stop between these two looks: the idle stop ran already when the turn began.
                let found = binding && await read();
                if (!found) {
                    await (this._turnStart ??= this._session.start({ signal }));
                    found = await read();
                }
                return found ? { from: "sandbox", value: found.value } : { from: "nowhere", reason: "it is only in the sandbox, which stopped again" };
            }, { timeoutMs, makeTimeoutError: () => workspaceFileError(C.TIMEOUT, `the sandbox gave no answer within ${TURN_START_TIMEOUT_MS / 1000} seconds`) });
        } catch (error: any) {
            return { from: "nowhere", reason: `it is only in the sandbox, and could not be read there: ${error?.message ?? error}` };
        }
    }

    private async _askOwnFolders(): Promise<readonly SandboxSessionFolder[]> {
        const profiles = await raceWithTimeoutAndSignal(() => this._session.provider.listProfiles(), {
            timeoutMs: PROFILES_TIMEOUT_MS, makeTimeoutError: () => workspaceFileError(C.TIMEOUT, "The sandbox provider gave no answer about its folders. Try again."),
        });
        const profile = profiles.find((one) => one?.profileId === this._session.profileId);
        if (!profile) throw workspaceFileError(C.ROOT_UNAVAILABLE, "The sandbox provider does not list the profile of this sandbox any more, so nobody knows its folders.");
        return (validateToolsSandboxProfile(profile).ownFolders ?? []).map((folder) => ({ ...folder, inSandbox: true }));
    }

    private _pathIn(candidate: string, folder: string): string | null {
        let file = candidate;
        if (this._session.sandboxOs === "windows") {
            const translated = translateWindowsSandboxPathForWorker(candidate, [folder], { allowTrailingSeparator: true });
            if (!translated.ok) return null;
            file = translated.workerPath;
        }
        file = path.resolve(file);
        return file === folder || file.startsWith(`${folder}/`) ? file : null;
    }

    /** The sandbox of now. Never the one of a newer session with this ID. */
    private async _now(folder: SandboxSessionFolder) {
        const { sessionId, lifetimeId, sandboxId, authority } = this._session;
        const binding = await authority.requireSessionSandboxBinding(sessionId);
        const sandbox = await authority.getToolsSandbox(sandboxId);
        if (binding.lifetimeId !== lifetimeId || binding.sandboxId !== sandboxId || binding.membershipState !== "active" || !sandbox
            || sandbox.computeState === "deleting" || sandbox.computeState === "deleted") {
            throw workspaceFileError(C.FOLDER_UNKNOWN, "This session is not in its sandbox any more, so its files cannot be read.");
        }
        const { allocationId, providerId, profileId, profileRevision, ownerId, lifetime } = sandbox;
        const runs = sandbox.computeState === "running" && allocationId !== null;
        const hasFolder = this._hasFolder(folder, sandbox);
        const neverStarted = allocationId === null && !sandbox.lastPodWorkspace && !sandbox.lastStoppedAt;
        return { hasFolder, neverStarted, binding: runs && hasFolder ? { sandboxId, allocationId, providerId, profileId, profileRevision, ownerId, lifetime } : null };
    }

    /** Whether the sandbox got this folder with its last start. A new folder of the session comes with the next one. */
    private _hasFolder(folder: SandboxSessionFolder, sandbox: ToolsSandboxAuthoritySandboxRow): boolean {
        if (folder.mountedAs === undefined) return true;
        // An empty revision: it started without folders. What an earlier start got does not count then.
        if (sandbox.workspaceRevision === "") return false;
        const isLive = sandbox.computeState === "starting" || sandbox.computeState === "running";
        const pod = isLive ? sandbox.podWorkspace : sandbox.lastPodWorkspace;
        // A start of an older version wrote down no folders.
        if (!pod) return isLive && sandbox.allocationId !== null;
        const wanted = this._session.workspace?.folders.find(({ name }) => name === folder.mountedAs);
        return pod.folders.some(({ name, sourceRef }) => name === folder.mountedAs && (!wanted || sourceRef === wanted.sourceRef));
    }

    /** Null: the sandbox does not run, or not with this folder. */
    private async _lookOnce<T>({ folder, path: at }: SandboxPlace, look: Look<T>, { signal, maxBytes = DEFAULT_WORKSPACE_FILE_MAX_BYTES, timeoutMs = READ_TIMEOUT_MS }: Caller & Limits): Promise<{ value: T } | null> {
        const { binding } = await this._now(folder);
        if (!binding) return null;
        const reader = new SandboxFolderReader({ files: this._session.provider.files, folder: { name: folder.name, path: folder.path }, binding },
            { maxBytes, timeoutMs }, signal);
        const found = await look(reader, at).then((value) => ({ value }), (error) => ({ error }));
        const now = (await this._now(folder)).binding;
        if (!now) return null;
        if (now.allocationId !== binding.allocationId) throw workspaceFileError(C.BUSY, "The sandbox started again while the file was read. Look at the file, then try again.");
        if ("value" in found) return found;
        if ((found.error as any)?.code === C.ASLEEP) return null;
        throw found.error;
    }
}

/** The file of an artifact. The words of the Workspace tab are for a person who looks at a list, and these are for the agent. */
export async function readArtifactInSandbox(files: SandboxSessionFiles, place: SandboxPlace, caller: Caller): Promise<Buffer> {
    try {
        const { bytes } = await files.look(place, (reader, at) => reader.bytes(at), caller);
        return Buffer.from(bytes);
    } catch (error: any) {
        const { file } = place;
        const said: Record<string, string> = {
            [C.NOT_FOUND]: `File not found in the sandbox: ${file}`,
            [C.NOT_A_FOLDER]: `File not found in the sandbox: ${file}`,
            [C.NOT_A_FILE]: `${file} is not a plain file. Pack a folder into one file first, for example with tar.`,
            [C.OUTSIDE]: `${file} is a link, or the path goes through one. Give the path of the file itself.`,
            [C.TOO_LARGE]: `${file} is too large. A sandbox hands over at most ${DEFAULT_WORKSPACE_FILE_MAX_BYTES / (1024 * 1024)} MB in one file, and some sandboxes less. Compress it, or split it and save each part.`,
            [C.DISABLED]: "This sandbox cannot hand over its files. Use write_artifact with content for a small text.",
        };
        throw typeof said[error?.code] === "string" ? workspaceFileError(error.code, said[error.code]) : error;
    }
}
