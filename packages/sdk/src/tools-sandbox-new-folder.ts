/**
 * Folders for `set_session_workspace` that are in a clone whose files are only in the sandbox. The agent works there, so only the
 * sandbox says if a folder exists. This host and the workspace provider look at the shared clone, where a new folder is missing. It is
 * made there, empty, so that all other checks and the later turns find it. Git shows no empty folder, so the shared clone stays clean.
 */
import type { SandboxSessionFiles } from "./tools-sandbox-session-files.js";
import { WORKSPACE_ERROR_CODES } from "./types.js";
import { WORKSPACE_FILE_ERROR_CODES as C, runWorkspaceFileCall } from "./workspace-files.js";

/** One folder of the call. `extra`: the name of an extra folder. */
export interface NewWorkspaceFolder { readonly root: string; readonly folder?: string; readonly extra?: string }

/** The answer of `work`, or `otherwise` when it fails with one of these codes. */
async function unless<T>(codes: readonly string[], otherwise: T, work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error: any) {
        if (codes.includes(error?.code)) return otherwise;
        throw error;
    }
}

/**
 * Makes the folder on this host when it is missing. False: a file or a link has its place. No link is followed, and each call runs in
 * a process of its own, as a file call of the portal does.
 */
async function makeFolderHere(rootPath: string, base: string, relative: string): Promise<boolean> {
    const call = (op: "stat" | "mkdir", at: string) => runWorkspaceFileCall({ op, base, rootPath, path: at, noLinks: true }, { roots: [], requireMarker: false });
    const look = async (): Promise<string> => (await call("stat", relative)).kind;
    return unless([C.OUTSIDE, C.NOT_A_FOLDER], false, async () => {
        if (await unless([C.NOT_FOUND], "missing", look) === "missing") {
            const parts = relative.split("/");
            for (let count = 1; count <= parts.length; count += 1) await unless([C.EXISTS], undefined, () => call("mkdir", parts.slice(0, count).join("/")));
        }
        return await look() === "dir";
    });
}

/** Null: all of them can be used, or are in no such clone. Else what the agent reads, and a folder that is missing in the sandbox makes none here. */
export async function readyNewFolders(files: SandboxSessionFiles, folders: readonly NewWorkspaceFolder[], caller: { readonly signal?: AbortSignal; readonly workflowStep?: string }): Promise<string | null> {
    const wanted = folders.flatMap(({ root, folder, extra }) => {
        const found = files.belowClone(root, folder ?? "");
        return found ? [{ ...found, refuse: (code: string, message: string) => `${code}: ${extra === undefined ? "" : `extra folder "${extra}": `}${message}` }] : [];
    });
    for (const { place, refuse } of wanted) {
        const kind = await files.look(place, (reader, at) => unless<string>([C.OUTSIDE], "link", () => unless<string>([C.NOT_FOUND, C.NOT_A_FOLDER], "missing", async () => (await reader.stat(at)).kind)), caller);
        if (kind === "missing") return refuse(WORKSPACE_ERROR_CODES.FOLDER_MISSING, `folder does not exist: ${place.file}`);
        if (kind !== "dir") return refuse(WORKSPACE_ERROR_CODES.FOLDER_MISSING, `not a folder (a file, or a path through a link): ${place.file}`);
    }
    for (const { place, rootPath, refuse } of wanted) {
        if (await makeFolderHere(rootPath, place.folder.path, place.path)) continue;
        return refuse(WORKSPACE_ERROR_CODES.PATH_INVALID, `${place.file} is a folder in your sandbox, but the shared clone has a file or a link in its place. So it cannot be a workspace folder. `
            + "Use the folder above it, or another name.");
    }
    return null;
}
