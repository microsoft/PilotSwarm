/**
 * The skills, agents and instruction files of a clone whose files are on the disk of the sandbox (`ToolsSandboxFiles.workspaceRoots`).
 *
 * The folder at the same path on the Worker is another one: an older version, without the agent's changes and its branch. So the
 * few files are read from the sandbox and laid into a private folder, at the same places, and the strict check of a folder
 * (checkWorkspacePath) reads that one. It alone decides what counts, with its own limits and words. The copy hides nothing from
 * it: a link is a link that leads nowhere, and a file that nobody read is there as one that is too large, never as an empty one.
 * Only a second name of a file (a hard link) is not seen. All these files are the agent's own, on the disk of its sandbox.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { raceWithTimeoutAndSignal } from "./null-tools-sandbox.js";
import type { SandboxFolderReader } from "./tools-sandbox-files.js";
import {
    MAX_REPO_AGENT_BYTES, MAX_REPO_AGENT_OVERFLOW, MAX_REPO_AGENTS, MAX_REPO_FOLDER_NAMES, MAX_REPO_INSTRUCTION_FILES, MAX_REPO_SKILL_BYTES,
    MAX_REPO_SKILL_ENTRIES, MAX_REPO_SKILL_FILES, MAX_REPO_SKILL_TREE_DEPTH, MAX_REPO_SKILL_TREE_ENTRIES, MAX_SCAN_SKILL_TOTAL_BYTES,
    REPO_INSTRUCTION_FILES, SKILL_BUDGET_REASON, checkWorkspacePath, type RepoScan,
} from "./workspace-check.js";
import { WORKSPACE_FILE_ERROR_CODES as C, workspaceFileError } from "./workspace-files.js";
import type { WorkspaceAdopt } from "./types.js";

export const SANDBOX_REPO_SCAN_TIMEOUT_MS = 10_000;
const ASKED_AT_ONCE = 8;
/** No file that the check reads may be larger. */
const MAX_FILE_BYTES = MAX_REPO_AGENT_BYTES;
/** "/dev/null" is no folder, so nothing can ever be behind it. */
const NOWHERE = "/dev/null/link";

type Kind = RepoScan["skipped"][number]["kind"];
type File = { readonly at: string; readonly size: number };
const FOLDER_OF: Readonly<Record<Kind, string>> = { instruction: ".github/instructions", agent: ".github/agents", skill: ".github/skills" };

/** What is at one place in the copy. `null`: a file that was not read. */
type Copied = "folder" | "link" | { readonly bytes: Uint8Array; readonly modifiedAt: number } | null;

type Adopt = Readonly<Pick<WorkspaceAdopt, "agents" | "skills" | "instructions" | "folder">>;

export interface SandboxRepoScanRequest {
    /** The folder that the session stands in. */
    readonly folder: string;
    /** The top of the clone, when `folder` is below it. */
    readonly checkout?: string | null;
    readonly adopt: Adopt;
    /** Whose files these are: the scans of one person wait for each other, and for nobody else's. */
    readonly queue: string;
    readonly timeoutMs?: number;
}

function atMost(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
    let free = limit;
    const waiting: Array<() => void> = [];
    return async (run) => {
        if (free > 0) free -= 1;
        else await new Promise<void>((go) => { waiting.push(go); });
        try {
            return await run();
        } finally {
            const next = waiting.shift();
            if (next) next();
            else free += 1;
        }
    };
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const join = (...parts: string[]) => parts.filter(Boolean).join("/");

/** Reads what the check can need, and nothing more. All paths are below the top of the clone. */
async function readFromSandbox(look: SandboxFolderReader, below: string, adopt: Adopt) {
    const ask = atMost(ASKED_AT_ONCE);
    const copy = new Map<string, Copied>();
    const skipped: RepoScan["skipped"] = [];

    /** Puts the reason in place of an answer that a single file or folder can fail with. Any other error ends the scan. */
    const instead = (kind: Kind, at: string, error: any, wanted: "file" | "folder"): void => {
        if (error?.code === C.NOT_FOUND) copy.delete(at);
        else if (error?.code === C.OUTSIDE) copy.set(at, "link");
        else if (error?.code === C.NOT_A_FILE) copy.set(at, "folder");
        else if (error?.code === C.NOT_A_FOLDER) { if (wanted === "folder") copy.set(at, null); }
        else if (error?.code === C.TOO_LARGE) copy.set(at, null);
        else if (error?.code === C.BUSY || error?.code === C.IO) {
            copy.delete(at);
            skipped.push({ kind, file: at, reason: error.message });
        } else throw error;
    };
    /** `size`: what the list said. It decided how much is read in all. */
    const read = async (kind: Kind, at: string, size = MAX_FILE_BYTES): Promise<void> => {
        try {
            const { bytes, modifiedAt } = await ask(() => look.bytes(at));
            if (bytes.length > size) throw workspaceFileError(C.BUSY, "the file grew at the moment; the next turn reads it again");
            copy.set(at, { bytes, modifiedAt: typeof modifiedAt === "number" && Number.isFinite(modifiedAt) ? modifiedAt : 0 });
        } catch (error) {
            instead(kind, at, error, "file");
        }
    };
    /** The entries of a folder. Each has its place in the copy before one of them is read. */
    const list = async (kind: Kind, at: string) => {
        try {
            const entries = (await ask(() => look.list(at))).entries.sort(byName);
            copy.set(at, "folder");
            for (const one of entries) copy.set(join(at, one.name), one.kind === "link" ? "link" : one.kind === "file" ? null : "folder");
            return entries;
        } catch (error) {
            instead(kind, at, error, "folder");
            return [];
        }
    };
    const readSome = async (kind: Kind, at: string, ending: string, most: number): Promise<void> => {
        const entries = await list(kind, at);
        if (entries.length > MAX_REPO_FOLDER_NAMES) return;
        const files = entries.filter(({ name }) => name.endsWith(ending)).slice(0, most);
        await Promise.all(files.filter((one) => one.kind === "file" && one.size <= MAX_FILE_BYTES).map(({ name, size }) => read(kind, join(at, name), size)));
    };
    /** The files of a skill in the order of the check: SKILL.md, then the others by their names. */
    const listSkill = async (skill: string): Promise<{ skill: string; files: File[]; isRefused: boolean }> => {
        let names = 0;
        let isRefused = false;
        const walk = async (at: string, depth: number): Promise<File[]> => {
            const entries = await list("skill", at);
            names += entries.length;
            if (names > MAX_REPO_SKILL_TREE_ENTRIES || (depth === MAX_REPO_SKILL_TREE_DEPTH && entries.some(({ kind }) => kind === "dir"))) isRefused = true;
            return (await Promise.all(entries.map(async ({ name, kind, size }) =>
                (kind === "file" ? [{ at: join(at, name), size }] : kind === "dir" && !isRefused ? await walk(join(at, name), depth + 1) : [])))).flat();
        };
        const files = await walk(skill, 0);
        const main = files.filter(({ at }) => at === `${skill}/SKILL.md`);
        return { skill, isRefused, files: main.length === 0 || isRefused ? main : [...main, ...files.filter((one) => one !== main[0])] };
    };
    /** As much text as the check takes from all skills together. A skill that does not fit is left out, and costs nothing else. */
    const readSkills = async (at: string): Promise<void> => {
        const entries = await list("skill", at);
        if (entries.length > MAX_REPO_SKILL_ENTRIES) return;
        const wanted: File[] = [];
        let left = MAX_SCAN_SKILL_TOTAL_BYTES;
        for (const { skill, files, isRefused } of await Promise.all(entries.filter(({ kind }) => kind === "dir").map(({ name }) => listSkill(join(at, name))))) {
            if (files.length === 0 || files[0].size > MAX_FILE_BYTES) continue;
            const most = Math.min(MAX_REPO_SKILL_BYTES, left);
            const some: File[] = [];
            let bytes = 0;
            let fits = true;
            for (const file of files) {
                if (file.size > MAX_FILE_BYTES || some.length === MAX_REPO_SKILL_FILES) continue;
                if (bytes + file.size <= most) {
                    some.push(file);
                    bytes += file.size;
                } else if (most === left) fits = false;
            }
            if (fits) {
                wanted.push(...some);
                if (!isRefused) left -= bytes;
            } else {
                for (const place of [...copy.keys()]) if (place === skill || place.startsWith(`${skill}/`)) copy.delete(place);
                skipped.push({ kind: "skill", file: `${FOLDER_OF.skill}/${path.posix.basename(skill)}`, reason: SKILL_BUDGET_REASON });
            }
        }
        await Promise.all(wanted.map(({ at: file, size }) => read("skill", file, size)));
    };
    const isThere = async (at: string): Promise<boolean> => {
        try {
            await ask(() => look.stat(at));
            return true;
        } catch (error: any) {
            if (error?.code === C.OUTSIDE) return true;
            if (error?.code === C.NOT_FOUND || error?.code === C.NOT_A_FOLDER) return false;
            throw error;
        }
    };

    // Without its folder a session has nothing, also not the files of the clone around it.
    const stand = async () => {
        const { kind } = await ask(() => look.stat(below)).catch((error) => {
            throw error?.code === C.NOT_FOUND ? workspaceFileError(C.NOT_FOUND, "the folder of the session is not there any more") : error;
        });
        if (kind !== "dir") throw workspaceFileError(C.NOT_A_FOLDER, "the folder of the session is no folder any more");
    };
    // The nearest repository counts, as on the Worker: the session can stand in a submodule.
    const parts = below.split("/").filter(Boolean);
    const above = parts.map((_, index) => parts.slice(0, parts.length - index).join("/")).concat("");
    const [isRepository] = await Promise.all([Promise.all(above.map((at) => isThere(join(at, ".git")))), stand()]);
    const clone = above.find((_, index) => isRepository[index]);
    if (clone !== undefined) copy.set(join(clone, ".git"), "folder");
    const top = clone ?? below;
    await Promise.all([
        ...(adopt.instructions ? [
            ...[...new Set([below, top])].flatMap((at) => REPO_INSTRUCTION_FILES.map((name) => read("instruction", join(at, name)))),
            readSome("instruction", join(top, FOLDER_OF.instruction), ".instructions.md", MAX_REPO_INSTRUCTION_FILES),
        ] : []),
        ...(adopt.agents ? [readSome("agent", join(top, FOLDER_OF.agent), ".agent.md", MAX_REPO_AGENTS + MAX_REPO_AGENT_OVERFLOW)] : []),
        ...(adopt.skills ? [readSkills(join(top, FOLDER_OF.skill))] : []),
    ]);
    return { copy, skipped };
}

async function write(home: string, copy: ReadonlyMap<string, Copied>, timeLeft: () => number): Promise<void> {
    for (const [at, what] of copy) {
        timeLeft();
        const file = path.join(home, at);
        if (!copy.has(path.posix.dirname(at))) await fs.mkdir(path.dirname(file), { recursive: true });
        if (what === "folder") await fs.mkdir(file, { recursive: true });
        else if (what === "link") await fs.symlink(NOWHERE, file);
        else {
            await fs.writeFile(file, what?.bytes ?? "", { flag: "wx", mode: 0o600 });
            // The time is a part of what a session remembers of an instruction file.
            if (what) await fs.utimes(file, what.modifiedAt / 1000, what.modifiedAt / 1000);
            else await fs.truncate(file, MAX_FILE_BYTES + 1);
        }
    }
}

/** Nothing counts, and each kind that could have counted says why. */
export function nothingFromSandbox(adopt: Adopt, reason: string): RepoScan {
    const kinds: Kind[] = [...(adopt.instructions ? ["instruction" as const] : []), ...(adopt.agents ? ["agent" as const] : []), ...(adopt.skills ? ["skill" as const] : [])];
    return {
        agents: [], skills: [], skipped: kinds.map((kind) => ({ kind, file: FOLDER_OF[kind], reason })), strictNoFollow: true,
        ...(adopt.instructions ? { instructions: [], instructionText: [] } : {}), ...(adopt.skills ? { skillFiles: {} } : {}),
    };
}

/**
 * The same answer as a strict scan of this folder, but from the files in the sandbox that `sandbox` reads. It throws when the
 * sandbox gives no answer. Then nothing may count (nothingFromSandbox), and never the files of the Worker.
 */
export async function scanRepoInSandbox(sandbox: SandboxFolderReader, { folder, checkout, adopt, queue, timeoutMs: most = SANDBOX_REPO_SCAN_TIMEOUT_MS }: SandboxRepoScanRequest): Promise<RepoScan> {
    const clone = checkout ?? folder;
    const below = path.posix.relative(clone, folder);
    if (below === ".." || below.startsWith("../")) throw new Error("the folder is not in its clone");
    const endsAt = Date.now() + most;
    const over = new AbortController();
    /** One end, and one Stop, for all of it: the questions, the copy and the check. */
    const timeLeft = () => {
        sandbox.signal?.throwIfAborted();
        const left = endsAt - Date.now();
        if (left <= 0) throw workspaceFileError(C.TIMEOUT, "it took too long");
        return left;
    };
    let home: string | undefined;
    try {
        const look = sandbox.in({ name: "working", path: clone }, { maxBytes: MAX_FILE_BYTES, maxEntries: MAX_REPO_FOLDER_NAMES + 1, endsAt }, over.signal);
        const { copy, skipped } = await readFromSandbox(look, below, adopt);
        home = await fs.mkdtemp(path.join(os.tmpdir(), "ps-repo-scan-"));
        await fs.mkdir(path.join(home, below), { recursive: true });
        await write(home, copy, timeLeft);
        const timeoutMs = timeLeft();
        const request = {
            rootName: "sandbox", rootPath: home, path: path.join(home, below), queue, timeoutMs,
            collect: {
                agents: adopt.agents, skills: adopt.skills, instructions: adopt.instructions, ...(adopt.folder ? { folder: true } : {}),
                instructionText: adopt.instructions, skillContent: adopt.skills, strictNoFollow: true,
            },
        };
        const checked = await raceWithTimeoutAndSignal(() => checkWorkspacePath(request), {
            timeoutMs, signal: sandbox.signal, makeTimeoutError: () => workspaceFileError(C.TIMEOUT, "it took too long"),
        });
        if (!checked.ok) throw new Error(checked.message);
        if (!checked.repo) throw new Error("the check gave no answer");
        checked.repo.skipped.push(...skipped);
        return checked.repo;
    } finally {
        // Ends the questions that nobody waits for any more.
        over.abort();
        if (home) await fs.rm(home, { recursive: true, force: true }).catch(() => {});
    }
}
