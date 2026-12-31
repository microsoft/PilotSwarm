/**
 * Repo-native agents and skills (docs/proposals/session-workspaces.md,
 * section 4.6).
 *
 * The path check (workspace-check.ts) reads `.github/agents/*.agent.md` and
 * names the folders under `.github/skills` when the provider's `adopt` asks
 * for them. This module turns that into CLI config for one session:
 *
 *   1. Parse each agent file: frontmatter plus the markdown body.
 *   2. Filter it: tools, MCP servers, model, name collisions.
 *   3. Report what was adopted and what was skipped, and hash what reaches
 *      the CLI, for the binding fingerprint.
 *
 * Repo agents run as native `task` children. The CLI limits each child to
 * its agent's tool list; RepoAgentAccess tells the native child guard
 * (native-subagents.ts) which children belong to adopted agents.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CustomAgentConfig } from "@github/copilot-sdk";
import type { RepoScan } from "./workspace-check.js";
import type { WorkspaceAdopt, WorkspaceAdoptionReport } from "./types.js";

export interface ParsedRepoAgent {
    name: string;
    description: string;
    prompt: string;
    /** Undefined when the file has no `tools` key: the CLI then gives the agent every tool. */
    tools?: string[];
    model?: string;
    hasMcpServers: boolean;
}

const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function unquote(value: string): string {
    const v = value.trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) return v.slice(1, -1);
    return v;
}

/** `[a, "b"]`, `a, b`, `'a, b'` or a single name. */
function toolList(value: string): string[] {
    const v = value.trim();
    const inner = v.startsWith("[") && v.endsWith("]") ? v.slice(1, -1) : unquote(v);
    return inner.split(",").map(unquote).filter(Boolean);
}

/**
 * Parse a GitHub custom agent file. Supported frontmatter keys: `name`
 * (defaults to the file name), `description`, `tools` (a YAML list, an
 * inline list, or a comma list), `model`, and `mcp-servers` (noted, never
 * used). Other keys are ignored. The body is the agent's prompt.
 */
export function parseRepoAgentFile(file: string, content: string): { ok: true; agent: ParsedRepoAgent } | { ok: false; reason: string } {
    // A byte-order mark and trailing spaces on the --- lines are allowed. A
    // file that opens a frontmatter block that does not parse is refused,
    // never read as all prompt: its `tools:` line would be lost, and the
    // agent would get every tool (review R8).
    const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const fallbackName = path.posix.basename(file).replace(/\.agent\.md$/, "");
    let meta: Record<string, string | string[]> = {};
    let body = text;
    let hasMcpServers = false;
    const allLines = text.split("\n");
    const fence = (line: string) => /^---[ \t]*$/.test(line);
    const firstContent = allLines.findIndex((line) => line.trim() !== "");
    if (firstContent >= 0 && allLines[firstContent].trimStart().startsWith("---")) {
        if (firstContent !== 0 || !fence(allLines[0])) {
            return { ok: false, reason: "the frontmatter must start with a --- line at the top of the file" };
        }
        const close = allLines.findIndex((line, index) => index > 0 && fence(line));
        if (close < 0) return { ok: false, reason: "the frontmatter has no closing ---" };
        const lines = allLines.slice(1, close);
        body = allLines.slice(close + 1).join("\n");
        let key: string | null = null;
        let block: string[] | null = null;
        const flush = () => {
            if (key && block) meta[key] = block.join(" ").replace(/\s+/g, " ").trim();
            block = null;
        };
        for (const line of lines) {
            if (block !== null) {
                if (/^\s/.test(line) || line.trim() === "") { block.push(line.trim()); continue; }
                flush();
            }
            if (!line.trim() || line.trim().startsWith("#")) continue;
            const item = /^\s+-\s+(.*)$/.exec(line);
            if (item && key) {
                const list = Array.isArray(meta[key]) ? meta[key] as string[] : [];
                list.push(unquote(item[1]));
                meta[key] = list;
                continue;
            }
            if (/^\s/.test(line)) continue; // nested mapping lines (mcp-servers)
            const pair = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
            if (!pair) continue;
            key = pair[1];
            const value = pair[2];
            if (key === "mcp-servers" || key === "mcpServers") hasMcpServers = true;
            if (value === ">" || value === "|" || value === ">-" || value === "|-") { block = []; continue; }
            meta[key] = value === "" ? [] : value;
        }
        flush();
    }
    const scalar = (k: string): string | undefined => (typeof meta[k] === "string" ? unquote(meta[k] as string) : undefined);
    const name = scalar("name") || fallbackName;
    if (!AGENT_NAME.test(name)) return { ok: false, reason: `invalid agent name "${name}"` };
    const prompt = body.trim();
    if (!prompt) return { ok: false, reason: "the agent file has no instructions" };
    let tools: string[] | undefined;
    if (Object.hasOwn(meta, "tools")) {
        const raw = meta.tools;
        tools = Array.isArray(raw) ? raw.filter(Boolean) : toolList(raw);
    }
    return {
        ok: true,
        agent: {
            name,
            description: scalar("description") || `Repo agent from ${file}.`,
            prompt,
            ...(tools !== undefined ? { tools } : {}),
            ...(scalar("model") ? { model: scalar("model") } : {}),
            hasMcpServers,
        },
    };
}

const SHELL = ["bash", "read_bash", "stop_bash", "list_bash"];
const EDIT = ["create", "edit", "apply_patch"];
const SEARCH = ["grep", "rg", "glob"];
/**
 * The names that an agent file may use for a group of tools, in lower case, and the tools that Copilot CLI 1.0.112 gives such an
 * agent. Measured with models of both tool families: GPT models have `apply_patch` and `rg` where others have `create`, `edit` and
 * `grep`. See https://docs.github.com/en/copilot/reference/custom-agents-configuration#tool-aliases. `agent` and `todo` are left out.
 */
const CLI_TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
    execute: SHELL, shell: SHELL, bash: SHELL, runcommands: SHELL,
    read: ["view"], notebookread: ["view"],
    edit: EDIT, multiedit: EDIT, write: EDIT, notebookedit: EDIT, create: ["create", "apply_patch"], editfiles: ["edit", "apply_patch"],
    search: SEARCH, codebase: SEARCH, grep: ["grep", "rg"],
    web: ["web_fetch"], webfetch: ["web_fetch"],
};

/** The real names for one entry of an agent's tool list. `*` is every tool that a group names. */
function cliToolNames(entry: string): readonly string[] {
    if (entry === "*") return [...new Set(Object.values(CLI_TOOL_GROUPS).flat())];
    const name = entry.toLowerCase();
    return Object.hasOwn(CLI_TOOL_GROUPS, name) ? CLI_TOOL_GROUPS[name] : [name];
}

export interface RepoAdoptionInput {
    scan: RepoScan | undefined;
    adopt: WorkspaceAdopt | undefined;
    /** The attach path. The CLI finds `.github/skills` at the scan's clone root, relative to it. */
    attachPath: string;
    /** Native tasks are on for this session (worker setting and the owner's copilot.native_tasks). */
    nativeTasks: boolean;
    /** Every adopted agent runs on the session's model; the child guard pins it anyway. */
    sessionModel: string;
    /** PilotSwarm's own tool names. A native child cannot call them, so repo agents never list them. */
    pilotswarmToolNames: ReadonlySet<string>;
    /** In a sandbox: the built-in tools that this session has. The CLI knows no group names for them, so they become real names. */
    sandboxBuiltInTools?: ReadonlySet<string>;
    /** Names that win a collision: the native profiles, the CLI's built-in agents, the worker's loaded agents. */
    reservedAgentNames: ReadonlySet<string>;
}

export interface RepoAdoption {
    customAgents: CustomAgentConfig[];
    skillDirectories: string[];
    report: WorkspaceAdoptionReport;
    /** A digest of everything that reaches the CLI. Set only when adopt asks for agents, skills or instructions. */
    hash?: string;
}

/** Filter the scanned repo content for one session (section 4.6). */
export function resolveRepoAdoption(input: RepoAdoptionInput): RepoAdoption {
    const { scan, adopt } = input;
    const skipped: WorkspaceAdoptionReport["skipped"] = [...(scan?.skipped ?? [])];
    const customAgents: CustomAgentConfig[] = [];
    const agentNames: string[] = [];
    if (adopt?.agents && scan) {
        const seen = new Set<string>();
        for (const { file, content } of scan.agents) {
            if (!input.nativeTasks) {
                skipped.push({ kind: "agent", file, reason: "native tasks are off for this session (copilot.native_tasks)" });
                continue;
            }
            const parsed = parseRepoAgentFile(file, content);
            if (!parsed.ok) {
                skipped.push({ kind: "agent", file, reason: parsed.reason });
                continue;
            }
            const agent = parsed.agent;
            if (input.reservedAgentNames.has(agent.name)) {
                skipped.push({ kind: "agent", file, name: agent.name, reason: "a PilotSwarm agent has this name" });
                continue;
            }
            if (seen.has(agent.name)) {
                skipped.push({ kind: "agent", file, name: agent.name, reason: "an earlier repo agent file has this name" });
                continue;
            }
            const dropped: string[] = [];
            let tools: string[] | undefined;
            // Without a list, the CLI gives an agent every tool.
            const listed = agent.tools ?? (input.sandboxBuiltInTools ? ["*"] : undefined);
            if (listed !== undefined) {
                tools = [];
                for (const tool of listed) {
                    if (tool.includes("/")) dropped.push(`${tool} (MCP tool)`);
                    else if (input.pilotswarmToolNames.has(tool)) dropped.push(`${tool} (PilotSwarm tool)`);
                    else if (input.sandboxBuiltInTools) {
                        const real = cliToolNames(tool).filter((name) => input.sandboxBuiltInTools!.has(name));
                        if (real.length === 0) dropped.push(`${tool} (not in this sandbox)`);
                        tools.push(...real.filter((name) => !tools!.includes(name)));
                    } else tools.push(tool);
                }
                // Never pass []: the CLI reads it as "no tools".
                if (tools.length === 0) {
                    skipped.push({
                        kind: "agent", file, name: agent.name,
                        reason: listed.length === 0 ? "the agent lists no tools" : `no usable tools: ${dropped.join(", ")}`,
                    });
                    continue;
                }
            }
            if (agent.hasMcpServers) dropped.push("its MCP servers");
            if (agent.model && agent.model !== input.sessionModel) dropped.push(`model ${agent.model} (runs on the session model)`);
            if (dropped.length > 0) skipped.push({ kind: "agent", file, name: agent.name, reason: `adopted without: ${dropped.join(", ")}` });
            seen.add(agent.name);
            agentNames.push(agent.name);
            customAgents.push({
                name: agent.name,
                description: agent.description,
                prompt: agent.prompt,
                ...(tools ? { tools } : {}),
                model: input.sessionModel,
                infer: true,
            } as CustomAgentConfig);
        }
    }
    const skills = adopt?.skills && scan ? [...scan.skills].sort() : [];
    // The skills folder is the clone root's, which is above the attach path
    // when the workspace is a subfolder of the clone.
    const skillDirectories = skills.length > 0 && typeof scan?.cloneRoot === "string"
        ? [path.join(input.attachPath, scan.cloneRoot, ".github", "skills")]
        : [];
    const repo = typeof scan?.cloneRoot === "string" ? path.basename(path.resolve(input.attachPath, scan.cloneRoot)) : undefined;
    const report: WorkspaceAdoptionReport = { ...(repo ? { repo } : {}), agents: [...agentNames].sort(), skills, skipped };
    const asked = Boolean(adopt?.agents || adopt?.skills || adopt?.instructions);
    return {
        customAgents,
        skillDirectories,
        report,
        ...(asked ? {
            hash: createHash("sha256").update(JSON.stringify({
                agents: customAgents.map((a) => [a.name, a.description, a.prompt, a.tools ?? null, (a as any).model]),
                skills,
                skillDirectories,
                // The CLI reads the instruction files when it creates or
                // resumes the session, so a changed file must resume it.
                ...(adopt?.instructions ? { instructions: scan?.instructions ?? [] } : {}),
            })).digest("hex"),
        } : {}),
    };
}

/** Two reports name the same agents, skills and skips, from every source. */
export function sameAdoption(a: WorkspaceAdoptionReport, b: WorkspaceAdoptionReport): boolean {
    const key = (r: WorkspaceAdoptionReport) => JSON.stringify([r.agents, r.skills, r.skipped, r.personal ?? null, r.loaded ?? null, ...(r.sandbox ? [r.sandbox] : [])]);
    return key(a) === key(b);
}

/** In a session with a sandbox (`agents` null: it has no native tasks): the report, and with it the note for the agent, names only what the session can really use. */
export function keepOfferedAdoption(report: WorkspaceAdoptionReport, agents: ReadonlySet<string> | null, skills: ReadonlyMap<string, AdoptionSourceKind>): void {
    for (const [kind, list] of [["repo", report], ["personal", report.personal], ["loaded", report.loaded], ["sandbox", report.sandbox]] as const) {
        if (!list) continue;
        for (const name of list.agents) {
            if (!agents?.has(name)) report.skipped.push({ kind: "agent", file: name, name, reason: agents ? "this session has none of its tools in the sandbox" : "this session cannot run native tasks", ...(kind === "repo" ? {} : { source: kind }) });
        }
        list.agents = list.agents.filter((name) => agents?.has(name));
        list.skills = [...skills].filter(([, from]) => from === kind).map(([name]) => name).sort();
    }
}

/** Each source's names, with how the note calls it. */
function adoptedGroups(report: WorkspaceAdoptionReport): Array<{ label: string; agents: string[]; skills: string[] }> {
    return [
        { label: "Repo", agents: report.agents, skills: report.skills },
        { label: "Your own", agents: report.personal?.agents ?? [], skills: report.personal?.skills ?? [] },
        { label: "Loaded", agents: report.loaded?.agents ?? [], skills: report.loaded?.skills ?? [] },
        { label: "Sandbox folder", agents: report.sandbox?.agents ?? [], skills: report.sandbox?.skills ?? [] },
    ];
}

/**
 * The note a turn gets when its adopted set is new or changed. `previous`
 * null means nothing was adopted before (the first adoption). "Your own"
 * are the person's folder's (section 4.11); "Loaded" were loaded by path (4.12); "Sandbox folder" are from the folder of the
 * session's sandbox provider in the person's home.
 */
export function adoptionNote(previous: WorkspaceAdoptionReport | null, next: WorkspaceAdoptionReport): string | undefined {
    const list = (names: string[]) => names.join(", ");
    if (!previous) {
        const parts = adoptedGroups(next).flatMap((group) => [
            group.agents.length ? `${group.label} agents available through the task tool: ${list(group.agents)}.` : "",
            group.skills.length ? `${group.label} skills available: ${list(group.skills)}.` : "",
        ]).filter(Boolean);
        return parts.length ? parts.join(" ") : undefined;
    }
    const diff = (before: string[], after: string[]) => ({
        added: after.filter((n) => !before.includes(n)),
        removed: before.filter((n) => !after.includes(n)),
    });
    const describe = (label: string, kind: string, d: { added: string[]; removed: string[] }) =>
        d.added.length || d.removed.length
            ? `${label} ${kind} changed: added ${list(d.added) || "none"}, removed ${list(d.removed) || "none"}.`
            : "";
    const before = adoptedGroups(previous);
    const parts = adoptedGroups(next).flatMap((group, i) => [
        describe(group.label, "agents", diff(before[i].agents, group.agents)),
        describe(group.label, "skills", diff(before[i].skills, group.skills)),
    ]).filter(Boolean);
    return parts.length ? parts.join(" ") : undefined;
}

/**
 * Which native children belong to adopted repo agents, from the runtime's
 * subagent events (never from model arguments). Per CLI handle.
 */
export class RepoAgentAccess {
    private readonly children = new Map<string, string>();

    constructor(
        private readonly names: ReadonlySet<string>,
        private readonly pilotswarmToolNames: ReadonlySet<string>,
    ) {}

    has(name: string): boolean {
        return this.names.has(name);
    }

    observe(event: any): void {
        if (event?.type === "subagent.started" && event.agentId && this.names.has(event.data?.agentName)) {
            this.children.set(event.agentId, event.data.agentName);
        } else if ((event?.type === "subagent.completed" || event?.type === "subagent.failed") && event.agentId) {
            this.children.delete(event.agentId);
        } else if (["session.idle", "session.error", "abort"].includes(event?.type) && !event.agentId) {
            this.children.clear();
        }
    }

    /**
     * A child of an adopted agent may use CLI tools: the CLI already limits
     * it to its agent's list. Never a PilotSwarm tool, and never `task`.
     */
    allowsHook(sessionId: string, toolName: string): boolean {
        return this.children.has(sessionId) && toolName !== "task" && !this.pilotswarmToolNames.has(toolName);
    }

    /** Never persist runtime identity maps with session config. */
    toJSON(): undefined { return undefined; }
}

// ─── Several sources: loaded files, the repo, the person's folder, the sandbox provider's folder ──────

/** Where adopted content comes from, winner first on a name clash (sections 4.11, 4.12). */
export type AdoptionSourceKind = "loaded" | "repo" | "personal" | "sandbox";

export interface AdoptionSource {
    kind: AdoptionSourceKind;
    scan: RepoScan | undefined;
    adopt: WorkspaceAdopt | undefined;
    /** The folder the scan ran on; skills sit under <attachPath>/<cloneRoot>/.github/skills. */
    attachPath: string;
    /** Skills given as folders of their own (loaded by path), instead of the scan's .github/skills names. */
    skillFolders?: Array<{ name: string; path: string; files?: Array<{ relPath: string; content: string }> }>;
}

export interface WorkspaceAdoptionInput extends Omit<RepoAdoptionInput, "scan" | "adopt" | "attachPath"> {
    /** In precedence order: on a name clash the earlier source wins. */
    sources: AdoptionSource[];
}

export interface WorkspaceAdoption extends RepoAdoption {
    /** Every adopted skill: its name, folder, optional snapshotted regular files, and source, winner first. */
    skills: Array<{ name: string; path: string; kind: AdoptionSourceKind; files?: Array<{ relPath: string; content: string }> }>;
    /**
     * The skills cannot be given to the CLI as one source's skills folder
     * (several sources, or a folder with a skill that lost a clash): the
     * caller links each adopted skill into a folder of its own
     * (linkSkillFolders) and gives the CLI that folder.
     */
    linkSkills: boolean;
}

const SOURCE_LABEL: Record<AdoptionSourceKind, string> = { loaded: "a loaded", repo: "the repo's", personal: "your own", sandbox: "the sandbox folder's" };

/**
 * Skipped entries for a view: entries of the same kind, source and reason
 * become one, with their names. A repo whose agents all pin a model then shows
 * one line, not one per agent. Single entries are unchanged. The recorded
 * event keeps every entry.
 */
export function groupSkipped<T extends { kind: string; name?: string; file?: string; reason: string; source?: string }>(
    skipped: readonly T[],
): Array<T | { kind: string; reason: string; source?: string; names: string[] }> {
    const groups = new Map<string, T[]>();
    for (const entry of skipped) {
        const key = JSON.stringify([entry.kind, entry.source ?? "", entry.reason]);
        const group = groups.get(key);
        if (group) group.push(entry);
        else groups.set(key, [entry]);
    }
    return [...groups.values()].map((group) => (group.length === 1 ? group[0] : {
        kind: group[0].kind,
        reason: group[0].reason,
        ...(group[0].source ? { source: group[0].source } : {}),
        names: group.map((entry) => entry.name ?? entry.file ?? "").filter(Boolean),
    }));
}

/**
 * Adoption from several sources (sections 4.6, 4.11, 4.12): files loaded by
 * path first, then the repo's, then the person's own folder, then the folder of the sandbox provider. A name taken by
 * an earlier source is skipped in a later one, with the reason. With the
 * repo as the only source, the result is resolveRepoAdoption's.
 */
export function resolveWorkspaceAdoption(input: WorkspaceAdoptionInput): WorkspaceAdoption {
    const { sources, ...rest } = input;
    const live = sources.filter((source) => source.adopt || (source.skillFolders?.length ?? 0) > 0);
    if (live.length <= 1 && (live[0]?.kind ?? "repo") === "repo" && !(live[0]?.skillFolders?.length)) {
        const only = live[0];
        const single = resolveRepoAdoption({ ...rest, scan: only?.scan, adopt: only?.adopt, attachPath: only?.attachPath ?? "" });
        const skillPath = single.skillDirectories[0];
        return {
            ...single,
            skills: single.report.skills.map((name) => ({
                name,
                path: path.join(skillPath ?? "", name),
                kind: "repo" as const,
                ...(only?.scan?.skillFiles?.[name] ? { files: only.scan.skillFiles[name] } : {}),
            })),
            linkSkills: false,
        };
    }
    const customAgents: CustomAgentConfig[] = [];
    const skills: WorkspaceAdoption["skills"] = [];
    const skipped: WorkspaceAdoptionReport["skipped"] = [];
    const winner = new Map<string, AdoptionSourceKind>();
    const skillWinner = new Map<string, AdoptionSourceKind>();
    const lists: Record<AdoptionSourceKind, { agents: string[]; skills: string[] }> = {
        loaded: { agents: [], skills: [] }, repo: { agents: [], skills: [] }, personal: { agents: [], skills: [] }, sandbox: { agents: [], skills: [] },
    };
    let repoName: string | undefined;
    let lostSkill = false;
    let skillSourceCount = 0;
    const hashParts: unknown[] = [];
    for (const source of live) {
        const tag = source.kind === "repo" ? {} : { source: source.kind as "personal" | "loaded" | "sandbox" };
        const one = resolveRepoAdoption({ ...rest, scan: source.scan, adopt: source.adopt, attachPath: source.attachPath });
        for (const skip of one.report.skipped) skipped.push({ ...skip, ...tag });
        if (source.kind === "repo" && one.report.repo) repoName = one.report.repo;
        for (const agent of one.customAgents) {
            const taken = winner.get(agent.name);
            if (taken) {
                skipped.push({ kind: "agent", file: agent.name, name: agent.name, reason: `${SOURCE_LABEL[taken]} agent has this name`, ...tag });
                continue;
            }
            winner.set(agent.name, source.kind);
            customAgents.push(agent);
            lists[source.kind].agents.push(agent.name);
        }
        const folders = source.skillFolders
            ?? one.report.skills.map((name) => ({
                name,
                path: path.join(one.skillDirectories[0] ?? "", name),
                ...(source.scan?.skillFiles?.[name] ? { files: source.scan.skillFiles[name] } : {}),
            }));
        if (folders.length > 0) skillSourceCount += 1;
        for (const folder of folders) {
            const taken = skillWinner.get(folder.name);
            if (taken) {
                lostSkill = true;
                skipped.push({ kind: "skill", file: folder.name, name: folder.name, reason: `${SOURCE_LABEL[taken]} skill has this name`, ...tag });
                continue;
            }
            skillWinner.set(folder.name, source.kind);
            skills.push({ ...folder, kind: source.kind });
            lists[source.kind].skills.push(folder.name);
        }
        hashParts.push([source.kind, one.hash ?? null, folders.map((f) => [f.name, f.path])]);
    }
    const linkSkills = skillSourceCount > 1 || lostSkill || live.some((source) => (source.skillFolders?.length ?? 0) > 0);
    const skillDirectories = linkSkills || skills.length === 0
        ? []
        : [path.dirname(skills[0].path)];
    const sorted = (names: string[]) => [...names].sort();
    const report: WorkspaceAdoptionReport = {
        ...(repoName ? { repo: repoName } : {}),
        agents: sorted(lists.repo.agents),
        skills: sorted(lists.repo.skills),
        skipped,
        ...(lists.personal.agents.length || lists.personal.skills.length
            ? { personal: { agents: sorted(lists.personal.agents), skills: sorted(lists.personal.skills) } } : {}),
        ...(lists.loaded.agents.length || lists.loaded.skills.length
            ? { loaded: { agents: sorted(lists.loaded.agents), skills: sorted(lists.loaded.skills) } } : {}),
        ...(lists.sandbox.agents.length || lists.sandbox.skills.length
            ? { sandbox: { agents: sorted(lists.sandbox.agents), skills: sorted(lists.sandbox.skills) } } : {}),
    };
    return {
        customAgents,
        skills,
        skillDirectories,
        linkSkills,
        report,
        hash: createHash("sha256").update(JSON.stringify(hashParts)).digest("hex"),
    };
}

/**
 * The folder of links for adopted skills from several sources: one link per
 * skill, named by the skill, to its folder. Local to this worker; rebuilt
 * whenever the set changes. Returns the folder.
 */
export function linkSkillFolders(dir: string, skills: Array<{ name: string; path: string }>): string {
    fs.mkdirSync(dir, { recursive: true });
    const wanted = new Map(skills.map((skill) => [skill.name, skill.path]));
    for (const entry of fs.readdirSync(dir)) {
        const target = wanted.get(entry);
        const full = path.join(dir, entry);
        let current: string | null = null;
        try { current = fs.readlinkSync(full); } catch { current = null; }
        if (target === undefined || current !== target) fs.rmSync(full, { force: true, recursive: true });
    }
    for (const [name, target] of wanted) {
        const full = path.join(dir, name);
        if (!fs.existsSync(full) && !isLink(full)) fs.symlinkSync(target, full, "dir");
    }
    return dir;
}

function isLink(full: string): boolean {
    try { return fs.lstatSync(full).isSymbolicLink(); } catch { return false; }
}

const SAFE_SNAPSHOT_SEGMENT = /[^A-Za-z0-9._-]/g;
function safeSnapshotSegment(value: string, fallback: string): string {
    const cleaned = String(value || "").replace(SAFE_SNAPSHOT_SEGMENT, "_").slice(0, 120);
    return !cleaned || cleaned === "." || cleaned === ".." ? fallback : cleaned;
}

/**
 * Worker-private adoption snapshot base directory for managed sandbox sessions.
 * Lives outside every pinned workspace folder, mode 0700, per session and lifetime.
 */
const SNAPSHOT_BASE_PREFIX = "pilotswarm-sandbox-adoption";
const activeWorkerSnapshotTags = new Set<string>();

function snapshotHostPrefix(): string {
    return safeSnapshotSegment(os.hostname(), "host");
}

function normalizeWorkerSnapshotTag(workerTag?: string): string {
    const host = snapshotHostPrefix();
    const raw = typeof workerTag === "string" && workerTag.trim().length > 0 ? workerTag.trim() : "default";
    const safe = safeSnapshotSegment(raw, "default");
    const withHost = safe.startsWith(`${host}-`) ? safe : `${host}-${safe}`;
    return /-pid-\d+$/.test(withHost) ? withHost : `${withHost}-pid-${process.pid}`;
}

function managedAdoptionSnapshotBaseDir(baseTmpDir: string, workerTag?: string): string {
    return path.join(baseTmpDir, `${SNAPSHOT_BASE_PREFIX}-${normalizeWorkerSnapshotTag(workerTag)}`);
}

function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err: any) {
        return err?.code === "EPERM";
    }
}

export function managedAdoptionSnapshotRoot(baseTmpDir: string, sessionId: string, lifetimeId?: string, workerTag?: string): string {
    const base = path.join(managedAdoptionSnapshotBaseDir(baseTmpDir, workerTag), safeSnapshotSegment(sessionId, "session"));
    return lifetimeId ? path.join(base, safeSnapshotSegment(lifetimeId, "lifetime")) : base;
}

/**
 * d4m2: Ensure a directory exists as a real non-symlink directory owned by the current process uid
 * with exact permissions 0700. Refuses any pre-made symlink, non-directory, foreign owner, or
 * directory whose permissions cannot be tightened to 0700.
 */
function ensureOwnedPrivateDir(dirPath: string): boolean {
    try {
        try {
            fs.mkdirSync(dirPath, { mode: 0o700 });
        } catch (err: any) {
            if (err?.code !== "EEXIST") return false;
        }
        let st = fs.lstatSync(dirPath);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
        if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
        if ((st.mode & 0o777) !== 0o700) {
            fs.chmodSync(dirPath, 0o700);
            st = fs.lstatSync(dirPath);
            if (st.isSymbolicLink() || !st.isDirectory()) return false;
            if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
            if ((st.mode & 0o777) !== 0o700) return false;
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Materialize regular-file copies (never symlinks) of O_NOFOLLOW-read adopted instructions & skills
 * into a worker-private mode-0700 directory per worker, session, and lifetime.
 */
export function materializeManagedAdoptionSnapshot(
    baseTmpDir: string,
    sessionId: string,
    lifetimeId: string,
    content: {
        instructions: Array<{ file: string; content: string }>;
        skills: Array<{ name: string; files?: Array<{ relPath: string; content: string }> }>;
    },
    workerTag?: string,
): { rootDir: string | null; skillsDir: string | null; instructionsDir: string | null } {
    const normalizedTag = normalizeWorkerSnapshotTag(workerTag);
    activeWorkerSnapshotTags.add(normalizedTag);
    const legacyFixed = path.join(baseTmpDir, SNAPSHOT_BASE_PREFIX);
    try {
        // d4m2: Also refuse if a pre-made symlink sits at the legacy fixed base name in baseTmpDir.
        const legacyStat = fs.lstatSync(legacyFixed);
        if (legacyStat.isSymbolicLink()) {
            return { rootDir: null, skillsDir: null, instructionsDir: null };
        }
    } catch {}
    const parentRoot = path.join(baseTmpDir, `${SNAPSHOT_BASE_PREFIX}-${normalizedTag}`);
    const safeSession = safeSnapshotSegment(sessionId, "session");
    const safeLifetime = safeSnapshotSegment(lifetimeId, "lifetime");
    const sessionRoot = path.join(parentRoot, safeSession);
    const rootDir = path.join(sessionRoot, safeLifetime);

    // d4m2: Never accept a pre-made symlink or foreign-owned directory at any snapshot ancestor.
    if (!ensureOwnedPrivateDir(parentRoot) || !ensureOwnedPrivateDir(sessionRoot)) {
        return { rootDir: null, skillsDir: null, instructionsDir: null };
    }

    // d4m3: Remove stale sibling lifetime snapshots for this session before writing the current lifetime.
    try {
        for (const entry of fs.readdirSync(sessionRoot)) {
            if (entry === safeLifetime) continue;
            try { fs.rmSync(path.join(sessionRoot, entry), { recursive: true, force: true }); } catch {}
        }
    } catch {}

    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}
    if (!ensureOwnedPrivateDir(rootDir)) {
        return { rootDir: null, skillsDir: null, instructionsDir: null };
    }

    let skillsDir: string | null = null;
    const validSkills = content.skills.filter((s) => Array.isArray(s.files) && s.files.length > 0);
    if (validSkills.length > 0) {
        const candidateSkillsDir = path.join(rootDir, "skills");
        if (ensureOwnedPrivateDir(candidateSkillsDir)) {
            skillsDir = candidateSkillsDir;
            for (const skill of validSkills) {
                const skillName = safeSnapshotSegment(skill.name, "");
                if (!skillName) continue;
                const sDir = path.join(skillsDir, skillName);
                if (!ensureOwnedPrivateDir(sDir)) continue;
                for (const f of skill.files!) {
                    const parts = String(f.relPath || "").split("/").filter(Boolean);
                    if (parts.length === 0 || parts.some((p) => p === "." || p === ".." || p.includes("\\") || p.includes("\0"))) continue;
                    const dest = path.join(sDir, ...parts);
                    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
                    fs.writeFileSync(dest, f.content, { encoding: "utf8", mode: 0o600 });
                }
            }
        }
    }

    let instructionsDir: string | null = null;
    const validInstructions = content.instructions.filter((i) => typeof i.content === "string" && i.content.trim().length > 0);
    if (validInstructions.length > 0) {
        const candidateInstructionsDir = path.join(rootDir, "instructions");
        if (ensureOwnedPrivateDir(candidateInstructionsDir)) {
            instructionsDir = candidateInstructionsDir;
            validInstructions.forEach((inst, idx) => {
                const safeName = `${String(idx).padStart(2, "0")}-${safeSnapshotSegment(inst.file.replace(/\//g, "_"), "instructions.md")}`;
                fs.writeFileSync(path.join(instructionsDir!, safeName), inst.content, { encoding: "utf8", mode: 0o600 });
            });
        }
    }

    return { rootDir, skillsDir, instructionsDir };
}

/**
 * d4m3 + n5m2: Sweep leftover worker-private adoption snapshots at worker start.
 * Only sweeps this worker's OWN snapshot base OR stale bases whose PID is no longer alive —
 * never removes snapshots belonging to another live worker process or sibling worker instance.
 * Refuses to follow symlinks or touch directories not owned by this process (d4m2).
 */
export function sweepManagedAdoptionSnapshots(baseTmpDir: string, workerTag?: string): number {
    const ownTag = normalizeWorkerSnapshotTag(workerTag);
    const ownName = `${SNAPSHOT_BASE_PREFIX}-${ownTag}`;
    let removed = 0;
    try {
        for (const entry of fs.readdirSync(baseTmpDir)) {
            if (!entry.startsWith(`${SNAPSHOT_BASE_PREFIX}-`)) continue;
            const fullPath = path.join(baseTmpDir, entry);
            let st;
            try { st = fs.lstatSync(fullPath); } catch { continue; }
            if (st.isSymbolicLink() || !st.isDirectory()) continue;
            if (typeof process.getuid === "function" && st.uid !== process.getuid()) continue;

            if (entry === ownName) {
                try {
                    for (const child of fs.readdirSync(fullPath)) {
                        try { fs.rmSync(path.join(fullPath, child), { recursive: true, force: true }); removed++; } catch {}
                    }
                } catch {}
                continue;
            }
            const tag = entry.slice(`${SNAPSHOT_BASE_PREFIX}-`.length);
            if (activeWorkerSnapshotTags.has(tag)) continue;
            const pidMatch = /-pid-(\d+)$/.exec(tag);
            if (!pidMatch) continue;
            const pid = Number(pidMatch[1]);
            // d6m2 + d7m1: After a container restart that preserves /tmp, the new worker on this host
            // often reuses the same PID. Treat an inactive base with process.pid as stale ONLY when its
            // host prefix matches this host (so two containers sharing /tmp with the same PID never sweep each other).
            const ownHostPrefix = `${snapshotHostPrefix()}-`;
            const isSameHostReusedPid = pid === process.pid && tag.startsWith(ownHostPrefix);
            if (!isSameHostReusedPid && isPidAlive(pid)) continue;
            try {
                fs.rmSync(fullPath, { recursive: true, force: true });
                removed++;
            } catch {}
        }
    } catch {}
    return removed;
}

/** Remove the worker-private managed adoption snapshot directory for a session (or one lifetime). */
export function removeManagedAdoptionSnapshot(baseTmpDir: string, sessionId: string, lifetimeId?: string, workerTag?: string): void {
    try {
        fs.rmSync(managedAdoptionSnapshotRoot(baseTmpDir, sessionId, lifetimeId, workerTag), { recursive: true, force: true });
    } catch {}
}
