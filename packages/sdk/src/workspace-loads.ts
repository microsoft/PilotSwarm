/**
 * Agents and skills loaded by path (docs/proposals/session-workspaces.md,
 * section 4.12). A session loads a file that sits in one of its attached
 * folders (the working folder or an extra folder, defaults included):
 *
 *   load_agent({ path })   an .agent.md file: a native task agent from the next turn
 *   load_skill({ path })   a skill folder, or its SKILL.md: the body now, and a
 *                          skill the CLI offers from the next turn
 *
 * A load is saved with the session (its capability state), relative to its
 * root, so it survives moves: every worker mounts a root at the same path.
 * Every turn the file is read again, so edits take effect. A loaded agent or
 * skill wins over the repo's and the person's own of the same name.
 */
import { isBelowSandboxHomeFolder } from "./tools-sandbox.js";
import path from "node:path";
import type { WorkspaceLoad } from "./capability-catalog.js";
import { MAX_LOAD_FILE_BYTES, readWorkspaceFiles, type WorkspaceFileResult } from "./workspace-check.js";
import type { SandboxFolderReader } from "./tools-sandbox-files.js";
import type { SandboxSessionFiles } from "./tools-sandbox-session-files.js";
import { WORKSPACE_FILE_ERROR_CODES as C } from "./workspace-files.js";
import { parseRepoAgentFile, type AdoptionSource } from "./workspace-repo-agents.js";
import { frontmatterFields } from "./skills.js";
import { translateWindowsSandboxPathForWorker } from "./tools-sandbox-windows-path.js";

/** A folder this turn attached: where its root is, and where the folder is. */
export interface AttachedFolder { root: string; rootPath: string; path: string }

type AttachInfo = {
    root: string; rootPath: string; path: string;
    extras?: Array<{ root: string; rootPath: string; path: string }>;
} | undefined | null;

/** The working folder and every extra folder this turn attached. */
export function attachedFoldersOf(attach: AttachInfo): AttachedFolder[] {
    if (!attach) return [];
    return [
        { root: attach.root, rootPath: attach.rootPath, path: attach.path },
        ...(attach.extras ?? []).map((extra) => ({ root: extra.root, rootPath: extra.rootPath, path: extra.path })),
    ];
}

const within = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);

/**
 * Where a path the model gave is: absolute, or relative to the working
 * folder. It must be inside an attached folder (the deepest one that holds
 * it wins). The load keeps the path relative to that folder's root.
 */
export function resolveLoadPath(
    input: unknown,
    folders: AttachedFolder[],
    opts?: { readonly sandboxOs?: "linux" | "windows" },
): { ok: true; folder: AttachedFolder; absolute: string; rootRelative: string } | { ok: false; reason: string } {
    if (typeof input !== "string" || !input.trim() || input.includes("\0")) return { ok: false, reason: "path is required" };
    if (folders.length === 0) return { ok: false, reason: "this session has no attached folders in this turn" };
    let candidate = input;
    if (opts?.sandboxOs === "windows") {
        const translated = translateWindowsSandboxPathForWorker(
            candidate,
            folders.map((f) => path.normalize(f.path)),
            { allowTrailingSeparator: true },
        );
        if (!translated.ok) return { ok: false, reason: translated.error };
        candidate = translated.workerPath;
    }
    const absolute = path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(folders[0].path, candidate);
    const folder = folders
        .filter((candidate) => within(absolute, path.normalize(candidate.path)))
        .sort((a, b) => b.path.length - a.path.length)[0];
    if (!folder) {
        return { ok: false, reason: `${absolute} is not inside the working folder or an extra folder (${folders.map((f) => f.path).join(", ")})` };
    }
    const rootRelative = path.relative(folder.rootPath, absolute).split(path.sep).join("/");
    if (!rootRelative || rootRelative.startsWith("..")) return { ok: false, reason: `${absolute} is not inside its root` };
    return { ok: true, folder, absolute, rootRelative };
}

/** A SKILL.md: its name (frontmatter, else the folder's name), description and body. */
export function parseSkillFile(folderName: string, content: string): { ok: true; name: string; description: string; body: string } | { ok: false; reason: string } {
    const text = content.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
    let meta: Record<string, string> = {};
    let body = text;
    const lines = text.split("\n");
    if (/^---[ \t]*$/.test(lines[0] ?? "")) {
        const close = lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line));
        if (close < 0) return { ok: false, reason: "the frontmatter has no closing ---" };
        meta = frontmatterFields(lines.slice(1, close).join("\n"), { topLevelOnly: true });
        body = lines.slice(close + 1).join("\n");
    }
    const name = meta.name || folderName;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return { ok: false, reason: `invalid skill name "${name}"` };
    if (!body.trim()) return { ok: false, reason: "the skill has no instructions" };
    return { ok: true, name, description: meta.description ?? "", body: body.trim() };
}

export interface LoadReadOptions {
    timeoutMs?: number;
    strictNoFollow?: boolean;
    windowsCaseCheck?: boolean;
    /** Null: this host has the file too, or the sandbox does not have it yet. */
    readInSandbox?: (request: { kind: "agent" | "skill"; absolute: string }) => Promise<WorkspaceFileResult | null>;
}

/**
 * Reads a file that is only in the sandbox of the session. With a `caller` in the middle of a turn, else at its start. The rules
 * and the words are those of readWorkspaceFiles.
 */
export function loadsFromSandbox(files: SandboxSessionFiles | null | undefined, caller?: { readonly signal?: AbortSignal; readonly workflowStep?: string }): Pick<LoadReadOptions, "readInSandbox"> {
    if (!files) return {};
    const limits = { maxBytes: MAX_LOAD_FILE_BYTES };
    return { readInSandbox: async ({ kind, absolute }) => {
        const look = (reader: SandboxFolderReader, at: string) => readLoadInSandbox(reader, at, kind, absolute).catch((error) => {
            const said: Record<string, string> = {
                [C.NOT_FOUND]: "no such file or folder", [C.NOT_A_FOLDER]: "no such file or folder", [C.NOT_A_FILE]: "not a regular file",
                [C.OUTSIDE]: "traverses a symbolic link", [C.TOO_LARGE]: `larger than ${MAX_LOAD_FILE_BYTES / 1024} KB`,
            };
            if (typeof said[error?.code] !== "string") throw error;
            return { ok: false as const, reason: said[error.code] };
        });
        if (!caller) {
            const now = await files.atTurnStart(absolute, look, { ...limits, isFromSandbox: true });
            return now.from === "host" ? null : now.from === "sandbox" ? now.value : { ok: false, reason: now.reason };
        }
        try {
            const place = await files.place(absolute);
            return place && await files.look(place, look, { ...caller, ...limits });
        } catch (error: any) {
            if (caller.signal?.aborted) throw error;
            return { ok: false, reason: error?.message ?? String(error) };
        }
    } };
}

async function readLoadInSandbox(reader: SandboxFolderReader, at: string, kind: "agent" | "skill", absolute: string): Promise<WorkspaceFileResult> {
    const text = async (file: string) => Buffer.from((await reader.bytes(file)).bytes).toString("utf8");
    if (!at) return { ok: false, reason: "it resolves outside the folder it is in" };
    if (kind === "agent") return { ok: true, realPath: absolute, content: await text(at) };
    if ((await reader.stat(at)).kind === "dir") return { ok: true, realPath: path.join(absolute, "SKILL.md"), folder: absolute, content: await text(`${at}/SKILL.md`) };
    if (path.posix.basename(at) !== "SKILL.md") return { ok: false, reason: "a skill is a folder with a SKILL.md, or that SKILL.md file" };
    return { ok: true, realPath: absolute, folder: path.dirname(absolute), content: await text(at) };
}

/** Read the files behind loads (tools and the per-turn setup share this). */
export async function readLoadFiles(
    requests: Array<{ kind: "agent" | "skill"; absolute: string; folder: AttachedFolder }>,
    timeoutMsOrOpts?: number | LoadReadOptions,
): Promise<WorkspaceFileResult[]> {
    const { readInSandbox, ...opts }: LoadReadOptions = typeof timeoutMsOrOpts === "number" ? { timeoutMs: timeoutMsOrOpts } : (timeoutMsOrOpts ?? {});
    if (readInSandbox) {
        const found = await Promise.all(requests.map(readInSandbox));
        const here = await readLoadFiles(requests.filter((_request, index) => !found[index]), opts);
        return found.map((one) => one ?? here.shift()!);
    }
    const results = await readWorkspaceFiles(requests.map((request) => ({ kind: request.kind, path: request.absolute, within: request.folder.path, rootPath: request.folder.rootPath })), opts);
    // A session with a sandbox reads strictly, and may load what sandboxes wrote. A session on the Worker follows none of it.
    if (opts.strictNoFollow) return results;
    return results.map((result, index) => {
        const { absolute } = requests[index];
        if (![absolute, ...(result.ok ? [result.realPath, result.folder ?? ""] : [])].some(isBelowSandboxHomeFolder)) return result;
        return { ok: false, reason: `${absolute} is in a folder that tool sandboxes can write, so a session on the Worker does not load it. `
            + "Your user can move it to .github/skills or .github/agents in their home." };
    });
}

export interface ResolvedLoads {
    /** The "loaded" source for the adoption merge, winner first; absent when nothing loaded could be read. */
    source?: AdoptionSource;
    /** Loads left out this turn, and why. */
    skipped: Array<{ kind: "agent" | "skill"; file: string; name: string; reason: string; source: "loaded" }>;
    /** Loaded skills for load_skill by name. */
    skillCatalog: Array<{ name: string; description: string; prompt: string }>;
}

/**
 * Every turn: read each load again, inside this turn's attached folders. A
 * load whose folder is not attached, or whose file is gone or changed its
 * name, is left out with the reason.
 */
export async function resolveWorkspaceLoads(loads: WorkspaceLoad[], folders: AttachedFolder[], timeoutMsOrOpts?: number | LoadReadOptions): Promise<ResolvedLoads> {
    const skipped: ResolvedLoads["skipped"] = [];
    const wanted: Array<{ load: WorkspaceLoad; absolute: string; folder: AttachedFolder }> = [];
    for (const load of loads) {
        const file = `${load.root}:${load.path}`;
        const folder = folders
            .filter((candidate) => candidate.root === load.root && within(path.join(candidate.rootPath, load.path), path.normalize(candidate.path)))
            .sort((a, b) => b.path.length - a.path.length)[0];
        if (!folder) {
            skipped.push({ kind: load.kind, file, name: load.name, reason: "its folder is not attached in this turn", source: "loaded" });
            continue;
        }
        wanted.push({ load, absolute: path.join(folder.rootPath, load.path), folder });
    }
    const results = await readLoadFiles(wanted.map((w) => ({ kind: w.load.kind, absolute: w.absolute, folder: w.folder })), timeoutMsOrOpts);
    const agents: Array<{ file: string; content: string }> = [];
    const skillFolders: Array<{ name: string; path: string; files?: Array<{ relPath: string; content: string }> }> = [];
    const skillCatalog: ResolvedLoads["skillCatalog"] = [];
    wanted.forEach((w, index) => {
        const file = `${w.load.root}:${w.load.path}`;
        const result = results[index];
        if (!result?.ok) {
            skipped.push({ kind: w.load.kind, file, name: w.load.name, reason: result?.reason ?? "unreadable", source: "loaded" });
            return;
        }
        if (w.load.kind === "agent") {
            const parsed = parseRepoAgentFile(path.posix.basename(w.load.path), result.content);
            if (!parsed.ok || parsed.agent.name !== w.load.name) {
                skipped.push({ kind: "agent", file, name: w.load.name, source: "loaded",
                    reason: parsed.ok ? `the file now names agent "${parsed.agent.name}"; load it again` : parsed.reason });
                return;
            }
            agents.push({ file, content: result.content });
        } else {
            const parsed = parseSkillFile(path.basename(result.folder ?? ""), result.content);
            if (!parsed.ok || parsed.name !== w.load.name) {
                skipped.push({ kind: "skill", file, name: w.load.name, source: "loaded",
                    reason: parsed.ok ? `the file now names skill "${parsed.name}"; load it again` : parsed.reason });
                return;
            }
            const strict = typeof timeoutMsOrOpts === "object" && timeoutMsOrOpts?.strictNoFollow === true;
            skillFolders.push({ name: parsed.name, path: result.folder!, ...(strict ? { files: [{ relPath: "SKILL.md", content: result.content }] } : {}) });
            skillCatalog.push({ name: parsed.name, description: parsed.description, prompt: parsed.body });
        }
    });
    const source: AdoptionSource | undefined = agents.length > 0 || skillFolders.length > 0 ? {
        kind: "loaded",
        scan: { agents, skills: [], skipped: [], cloneRoot: "" },
        adopt: { agents: agents.length > 0, skills: false, instructions: false },
        attachPath: "",
        skillFolders,
    } : undefined;
    return { ...(source ? { source } : {}), skipped, skillCatalog };
}
