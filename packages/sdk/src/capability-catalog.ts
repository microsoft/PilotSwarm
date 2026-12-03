import { createHash } from "node:crypto";
import type { Tool } from "@github/copilot-sdk";
import type { FeatureOwner } from "./feature-flags.js";
import type { FactStore, EnhancedFactStore, FactRecord } from "./facts-store.js";

export type CapabilityKind = "skill" | "agent" | "tool" | "mcp";
export interface CapabilityArtifact {
    kind: CapabilityKind; name: string; description: string; body?: string;
    /** Opaque identity within one source revision. Never displayed as a path. */
    id?: string;
    skills?: string[]; tools?: string[]; mcpServers?: string[]; initialPrompt?: string;
}
export interface CapabilitySource {
    id: string; name: string; source: "static" | "published"; revision: string;
    scope: "shared" | "user"; owner?: FeatureOwner | null; packageId?: string;
    artifacts: CapabilityArtifact[]; tools: Map<string, Tool<any>>;
    mcpServers: Record<string, any>;
    /** Listed in a session's V2 skills index only where Workflows are on in it; search and load find it either way. */
    unlisted?: boolean;
    /**
     * Shipped with PilotSwarm itself (system and management plugins, SDK skill directories, bundled default agents).
     * A Base V2 session bound to a named agent lists and loads these with its own package (issue #442).
     */
    platform?: boolean;
}
export interface CapabilitySelection { sourceId: string; sourceRef?: string; tools: string[]; mcpServers: string[] }
export interface CapabilityState {
    revision: number; selections: CapabilitySelection[];
    requests?: Array<{ id: string; hash: string }>;
    /** Agents and skills this session loaded by path (load_agent, load_skill; section 4.12). */
    loads?: WorkspaceLoad[];
    /**
     * Workflows are on in this session (owner 2026-11-08T16:55Z): its instructions carry the Workflow guidance and it is
     * declared the Workflow tools. Set by enable_workflows or a lasting trigger; never cleared.
     */
    workflows?: true;
}
/**
 * One agent or skill file a session loaded by path. `path` is relative to
 * the root: every worker mounts a root at the same path, so the load
 * survives moves. The file is read again every turn.
 */
export interface WorkspaceLoad { kind: "agent" | "skill"; name: string; root: string; path: string }
/** The most files one session may load. */
export const MAX_WORKSPACE_LOADS = 32;
const LOAD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function normalizeLoads(value: unknown): WorkspaceLoad[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > MAX_WORKSPACE_LOADS) throw new Error("Invalid durable workspace loads");
    const seen = new Set<string>();
    return value.map((raw) => {
        const load = raw as WorkspaceLoad;
        const folder = typeof load?.path === "string" ? load.path : "";
        if (!load || (load.kind !== "agent" && load.kind !== "skill") || typeof load.name !== "string" || !LOAD_NAME.test(load.name)
            || typeof load.root !== "string" || !load.root || load.root.length > 128 || load.root.includes("/")
            || !folder || folder.length > 1024 || folder.startsWith("/") || folder.includes("\0")
            || folder.split("/").includes("..") || seen.has(`${load.kind}:${load.name}`)) {
            throw new Error("Invalid durable workspace load");
        }
        seen.add(`${load.kind}:${load.name}`);
        return { kind: load.kind, name: load.name, root: load.root, path: folder };
    });
}
export const EMPTY_CAPABILITY_STATE: CapabilityState = { revision: 0, selections: [] };
export function normalizeCapabilityState(value: unknown): CapabilityState {
    const state = value as CapabilityState;
    if (!state || !Number.isSafeInteger(state.revision) || state.revision < 0
        || !Array.isArray(state.selections) || state.selections.length > 32
        || state.requests !== undefined && (!Array.isArray(state.requests) || state.requests.length > 64)) {
        throw new Error("Invalid durable capability state");
    }
    const sourceIds = new Set<string>();
    const selections = state.selections.map(selection => {
        if (!selection || typeof selection.sourceId !== "string" || !selection.sourceId || selection.sourceId.length > 500
            || sourceIds.has(selection.sourceId)
            || selection.sourceRef !== undefined && (typeof selection.sourceRef !== "string" || selection.sourceRef.length > 4096)) {
            throw new Error("Invalid durable capability selection");
        }
        sourceIds.add(selection.sourceId);
        const clean = (names: unknown) => {
            if (!Array.isArray(names) || names.length > 64
                || names.some(name => typeof name !== "string" || !name || name.length > 200)
                || new Set(names).size !== names.length) throw new Error("Invalid durable capability names");
            return [...names].sort();
        };
        return { sourceId: selection.sourceId, ...(selection.sourceRef ? { sourceRef: selection.sourceRef } : {}),
            tools: clean(selection.tools), mcpServers: clean(selection.mcpServers) };
    });
    const requests = state.requests?.map(receipt => {
        if (!receipt || typeof receipt.id !== "string" || !receipt.id || receipt.id.length > 128
            || typeof receipt.hash !== "string" || !/^[a-f0-9]{64}$/.test(receipt.hash)) {
            throw new Error("Invalid durable capability request receipt");
        }
        return { id: receipt.id, hash: receipt.hash };
    });
    const loads = normalizeLoads(state.loads);
    if (state.workflows !== undefined && typeof state.workflows !== "boolean") throw new Error("Invalid durable workflows flag");
    return { revision: state.revision, selections, ...(requests ? { requests } : {}), ...(loads && loads.length > 0 ? { loads } : {}),
        ...(state.workflows === true ? { workflows: true as const } : {}) };
}

/** The next state with Workflows on (the revision advances by one; everything else is kept), or the same state when they are. */
export function withWorkflowsOn(state: CapabilityState): CapabilityState {
    if (state.workflows === true) return state;
    return normalizeCapabilityState({ ...state, revision: state.revision + 1, workflows: true });
}

/**
 * The next state with one load added (or replaced: same kind and name) or
 * removed. The revision advances by one; package selections are kept.
 */
export function withWorkspaceLoad(state: CapabilityState, change: { add: WorkspaceLoad } | { remove: { kind: WorkspaceLoad["kind"]; name: string } }): CapabilityState {
    const current = state.loads ?? [];
    const key = "add" in change ? change.add : change.remove;
    const rest = current.filter((load) => !(load.kind === key.kind && load.name === key.name));
    if (!("add" in change) && rest.length === current.length) throw new Error(`no ${key.kind} named "${key.name}" is loaded by path in this session`);
    const loads = "add" in change ? [...rest, change.add] : rest;
    if (loads.length > MAX_WORKSPACE_LOADS) throw new Error(`At most ${MAX_WORKSPACE_LOADS} agents and skills may be loaded in one session`);
    return normalizeCapabilityState({ ...state, revision: state.revision + 1, loads });
}
export function capabilityHash(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function visibleCapabilitySource(source: CapabilitySource, owner: FeatureOwner | null): boolean {
    return source.scope === "shared" || Boolean(owner && source.owner?.provider === owner.provider && source.owner.subject === owner.subject);
}
export type CapabilityOwnership = "static" | "owned" | "other_shared";
export function capabilityOwnership(source: CapabilitySource, owner: FeatureOwner | null): CapabilityOwnership {
    if (source.source === "static") return "static";
    if (owner && source.owner?.provider === owner.provider && source.owner.subject === owner.subject) return "owned";
    return "other_shared";
}
function ownershipRank(ownership: string): number {
    return ownership === "owned" ? 0 : ownership === "static" ? 1 : 2;
}
interface Ref { s: string; r: string; k: CapabilityKind | "source"; n: string }
export function capabilityRef(s: string, r: string, k: Ref["k"], n = ""): string {
    return "cap1." + Buffer.from(JSON.stringify({ s, r, k, n })).toString("base64url");
}
export function parseCapabilityRef(ref: unknown): Ref {
    if (typeof ref !== "string" || ref.length > 4096 || !/^cap1\.[A-Za-z0-9_-]+$/.test(ref)) throw new Error("Invalid capability reference");
    let v: any; try { v = JSON.parse(Buffer.from(ref.slice(5), "base64url").toString()); } catch { throw new Error("Invalid capability reference"); }
    if (!v || !["skill", "agent", "tool", "mcp", "source"].includes(v.k) || ![v.s, v.r, v.n].every(x => typeof x === "string")) throw new Error("Invalid capability reference");
    return v;
}
export function resolveCapabilitySource(sources: CapabilitySource[], owner: FeatureOwner | null, ref: string): { source: CapabilitySource; ref: Ref } {
    const parsed = parseCapabilityRef(ref);
    const source = sources.find(s => s.id === parsed.s && visibleCapabilitySource(s, owner));
    if (!source) throw new Error("Capability source unavailable or inaccessible; search again");
    if (source.revision !== parsed.r) throw new Error("Capability source changed; search again for the current revision");
    return { source, ref: parsed };
}
function tokens(text: string) { return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []; }
function lexicalTokens(text: string): string[] {
    const parts = tokens(text);
    const result = new Set(parts);
    // Human requests commonly add spaces or hyphens to compact product names
    // (for example, "deep wiki" for "deepwiki"). Index adjacent compounds in
    // both the query and catalog text so either spelling finds the same entry.
    for (let index = 0; index + 1 < parts.length; index++) result.add(parts[index] + parts[index + 1]);
    return [...result];
}
function lexicalScore(query: string, name: string, description: string): number {
    const qs = lexicalTokens(query); if (!qs.length) return 0;
    const names = new Set(lexicalTokens(name)); const words = new Set(lexicalTokens(description));
    const exact = tokens(name).join("") === tokens(query).join("");
    return qs.reduce((sum, t) => sum + (names.has(t) ? 5 : words.has(t) ? 1 : 0), exact ? 20 : 0);
}
function artifactId(artifact: CapabilityArtifact, index: number): string {
    return artifact.id ?? `${artifact.kind}:${index}:${artifact.name}`;
}
/** A session workspace's adopted repo agents and skills (session workspaces, section 4.6). */
export interface WorkspaceCapabilities {
    repo?: string;
    agents: Array<{ name: string; description?: string }>;
    skills: string[];
    /** Where they came from: the repo (default), the person's own folder (4.11), or loaded by path (4.12). */
    origin?: "repo" | "personal" | "loaded";
}
/**
 * Search hits for the working folder's adopted repo agents and skills. The
 * base instructions send the model to search_capabilities for any named
 * capability, and these are not in the catalog, so without them it reported
 * a repo agent as not found before using it. They carry no ref: nothing loads
 * or activates them; the hit says how to use them.
 */
export function workspaceCapabilityHits(workspace: WorkspaceCapabilities | undefined, args: { query: string; kinds?: CapabilityKind[] }, limit: number) {
    if (!workspace) return [];
    const kinds = args.kinds ?? ["skill", "agent", "tool", "mcp"];
    const origin = workspace.origin ?? "repo";
    const repo = workspace.repo ?? "the working folder's repo";
    // Where it came from, as the model reads it (sections 4.6, 4.11, 4.12).
    const from = origin === "personal" ? "From your own folder" : origin === "loaded" ? "Loaded by path in this session" : `Adopted from ${repo}`;
    const words = origin === "personal" ? "my own personal folder" : origin === "loaded" ? "loaded file" : `${workspace.repo ?? ""} repo repository`;
    const hits: any[] = [];
    if (kinds.includes("agent")) {
        for (const agent of workspace.agents) {
            const score = lexicalScore(args.query, agent.name, `${words} ${agent.description ?? ""}`);
            if (!score) continue;
            hits.push({ kind: "agent", name: agent.name, description: String(agent.description ?? "").slice(0, 600),
                source: "workspace", ownership: origin, scope: "session", ...(origin === "repo" ? { repo: workspace.repo } : {}),
                how_to_use: `${from}. Call the task tool with agent_type "${agent.name}"; it runs as a native task in this session's working folder, on the session's model.`,
                score });
        }
    }
    if (kinds.includes("skill")) {
        for (const skill of workspace.skills) {
            const score = lexicalScore(args.query, skill, `${words} skill`);
            if (!score) continue;
            hits.push({ kind: "skill", name: skill, description: "", source: "workspace", ownership: origin, scope: "session",
                ...(origin === "repo" ? { repo: workspace.repo } : {}), how_to_use: `${from}. Invoke it with the skill tool: skill "${skill}".`, score });
        }
    }
    return hits.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

/**
 * The capability sources one Base V2 session lists and loads automatically (issue #442).
 *
 * - Bound to a named agent: the PilotSwarm platform sources plus the agent's own package source.
 * - Not bound: every static source plus the owner's packages, one copy per package name
 *   (the private copy before the shared copy).
 *
 * Other sources stay reachable on demand through search_capabilities.
 */
export interface CapabilityScope {
    agentScoped: boolean;
    sourceIds: ReadonlySet<string>;
    /** The bound agent's own package source, when it is still visible to the session. */
    ownSourceId?: string;
}
function ownedCopyRank(source: CapabilitySource): number {
    return source.scope === "user" ? 0 : 1;
}
export function sessionCapabilityScope(sources: CapabilitySource[], owner: FeatureOwner | null,
    agent?: { sourceId?: string | null; revision?: string }): CapabilityScope {
    const ids = new Set<string>();
    if (agent) {
        for (const source of sources) if (source.platform === true && source.source === "static") ids.add(source.id);
        const own = agent.sourceId ? sources.find(source => source.id === agent.sourceId
            && (agent.revision === undefined || source.revision === agent.revision) && visibleCapabilitySource(source, owner)) : undefined;
        if (own) ids.add(own.id);
        return { agentScoped: true, sourceIds: ids, ...(own ? { ownSourceId: own.id } : {}) };
    }
    const ownedByName = new Map<string, CapabilitySource>();
    for (const source of sources) {
        const ownership = capabilityOwnership(source, owner);
        if (ownership === "static") { ids.add(source.id); continue; }
        if (ownership !== "owned") continue;
        const kept = ownedByName.get(source.name);
        const better = !kept || ownedCopyRank(source) < ownedCopyRank(kept)
            || (ownedCopyRank(source) === ownedCopyRank(kept) && source.id.localeCompare(kept.id) < 0);
        if (better) ownedByName.set(source.name, source);
    }
    for (const source of ownedByName.values()) ids.add(source.id);
    return { agentScoped: false, sourceIds: ids };
}

/**
 * The scope's source ids whose skill directories the worker may hand to the SDK: a source the worker has loaded at the
 * same revision as the session's sources. A Workflow child pinned to an earlier revision never gets the live one.
 */
export function liveSkillDirectoryScope(scope: CapabilityScope, sources: CapabilitySource[], live: CapabilitySource[]): Set<string> {
    const revisions = new Map(sources.map(source => [source.id, source.revision]));
    return new Set([...scope.sourceIds].filter(id => live.some(source => source.id === id && source.revision === revisions.get(id))));
}

/** Body-free inventory for automatic Base V2 discovery, limited to the session's capability scope when one is given. */
export function ownedAndStaticCapabilityInventory(sources: CapabilitySource[], owner: FeatureOwner | null,
    options: { includeUnlisted?: boolean; scope?: CapabilityScope } = {}) {
    const scope = options.scope ?? sessionCapabilityScope(sources, owner);
    const entries: Array<{ kind: "skill" | "agent"; name: string; description: string; package: string;
        ownership: CapabilityOwnership; scope: "shared" | "user"; ref: string }> = [];
    for (const source of sources) {
        if ((source.unlisted === true && options.includeUnlisted !== true) || !visibleCapabilitySource(source, owner)
            || !scope.sourceIds.has(source.id)) continue;
        const ownership = capabilityOwnership(source, owner);
        // Another user's shared package is listed only as the bound agent's own package.
        if (ownership === "other_shared" && source.id !== scope.ownSourceId) continue;
        for (const [index, artifact] of source.artifacts.entries()) {
            if (artifact.kind !== "skill" && artifact.kind !== "agent") continue;
            entries.push({ kind: artifact.kind, name: artifact.name,
                description: String(artifact.description ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
                package: source.name, ownership, scope: source.scope,
                ref: capabilityRef(source.id, source.revision, artifact.kind, artifactId(artifact, index)) });
        }
    }
    return entries.sort((a, b) => a.ownership.localeCompare(b.ownership)
        || a.package.localeCompare(b.package) || a.kind.localeCompare(b.kind)
        || a.name.localeCompare(b.name) || a.ref.localeCompare(b.ref));
}
function factValue(f: FactRecord): any {
    if (typeof f.value !== "string") return f.value;
    try { return JSON.parse(f.value); } catch { return { instructions: f.value }; }
}
function curatedSkill(f: FactRecord) { return f.shared === true && f.key.startsWith("skills/") && Boolean(f.scopeKey) && f.etag != null; }
export class CapabilityCatalog {
    constructor(private readonly getSources: () => CapabilitySource[], private readonly factStore?: FactStore | null, private readonly reservedPrefixes: string[] = []) {}
    private isCurated = (f: FactRecord) => curatedSkill(f) && !f.deletedAt && !this.reservedPrefixes.some(p => f.key.startsWith(p));
    async search(owner: FeatureOwner | null, readerSessionId: string, args: { query: string; limit?: number; kinds?: CapabilityKind[]; sources?: string[] }) {
        if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 2000) throw new Error("query must contain 1–2000 characters");
        if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1)) throw new Error("limit must be a positive integer");
        const limit = Math.max(1, Math.min(30, Math.trunc(args.limit ?? 8)));
        const kinds = args.kinds ?? ["skill", "agent", "tool", "mcp"];
        const origins = args.sources ?? ["static", "published", "curated"];
        if (!kinds.every(k => ["skill", "agent", "tool", "mcp"].includes(k)) || !origins.every(k => ["static", "published", "curated"].includes(k))) throw new Error("Unknown kind or source filter");
        const coverage: Record<string, string> = {};
        const hits: any[] = [];
        for (const origin of ["static", "published"]) {
            if (!origins.includes(origin)) continue;
            coverage[origin] = "available";
            const ranked: any[] = [];
            for (const source of this.getSources().filter(s => s.source === origin && visibleCapabilitySource(s, owner))) {
                for (const [index, a] of source.artifacts.entries()) {
                    if (!kinds.includes(a.kind)) continue;
                    const score = lexicalScore(args.query, a.name, `${source.name} ${a.description} ${(a.tools ?? []).join(" ")}`);
                    if (!score) continue;
                    ranked.push({ kind: a.kind, name: a.name, description: a.description.slice(0, 600), source: origin,
                        ref: capabilityRef(source.id, source.revision, a.kind, artifactId(a, index)),
                        source_ref: capabilityRef(source.id, source.revision, "source"), revision: source.revision, scope: source.scope,
                        ownership: capabilityOwnership(source, owner),
                        tools: a.tools, mcp_servers: a.mcpServers, score });
                }
            }
            // An owner's exact-name copy must not disappear behind a page of
            // equally matching packages shared by other publishers.
            ranked.sort((a, b) => b.score - a.score
                || ownershipRank(a.ownership) - ownershipRank(b.ownership)
                || a.ref.localeCompare(b.ref));
            ranked.slice(0, limit).forEach((h, i) => hits.push({ ...h, score: 1 / (60 + i + 1) }));
        }
        if (origins.includes("curated") && kinds.includes("skill")) {
            const store = this.factStore as EnhancedFactStore | undefined;
            if (!store?.capabilities?.search || typeof store.searchFacts !== "function") coverage.curated = "unavailable";
            else try {
                const result = await store.searchFacts(args.query, { mode: "hybrid", namespace: "skills", scope: "shared", limit }, { readerSessionId, unrestricted: false });
                coverage.curated = "available";
                result.facts.filter(this.isCurated).forEach((f, i) => {
                    const v = factValue(f);
                    hits.push({ kind: "skill", name: v?.name ?? f.key, description: String(v?.description ?? "").slice(0, 600),
                        source: "curated", scope: "shared", ownership: "curated", revision: String(f.etag),
                        ref: capabilityRef(`curated:${f.scopeKey}`, String(f.etag), "skill", f.key),
                        confidence: v?.confidence, expires_at: v?.expires_at, contradiction_count: v?.contradiction_count,
                        score: 1 / (60 + i + 1) });
                });
            } catch { coverage.curated = "unavailable"; }
        }
        hits.sort((a, b) => b.score - a.score
            || ownershipRank(a.ownership) - ownershipRank(b.ownership)
            || a.ref.localeCompare(b.ref));
        return { capabilities: hits.slice(0, limit), coverage };
    }
    async load(owner: FeatureOwner | null, readerSessionId: string, ref: string, kind: "skill" | "agent") {
        const parsed = parseCapabilityRef(ref);
        if (parsed.k !== kind) throw new Error(`Expected a ${kind} reference`);
        if (parsed.s.startsWith("curated:")) {
            if (kind !== "skill" || !parsed.n.startsWith("skills/") || !this.factStore) throw new Error("Invalid curated skill reference");
            const rows = await this.factStore.readFacts({ scopeKeys: [parsed.s.slice(8)], scope: "shared", limit: 1 }, { readerSessionId, unrestricted: false });
            const f = rows.facts.find(f => this.isCurated(f) && f.scopeKey === parsed.s.slice(8) && f.key === parsed.n);
            if (!f) throw new Error("Curated skill unavailable or inaccessible");
            if (String(f.etag) !== parsed.r) throw new Error("Curated skill changed; search again");
            return { ref, source: "curated", revision: parsed.r, skill: factValue(f) };
        }
        const { source } = resolveCapabilitySource(this.getSources(), owner, ref);
        let a = source.artifacts.find((artifact, index) => artifact.kind === kind && artifactId(artifact, index) === parsed.n);
        if (!a) {
            const named = source.artifacts.filter(artifact => artifact.kind === kind && artifact.name === parsed.n);
            if (named.length === 1) a = named[0];
        }
        if (!a) throw new Error("Capability unavailable; search again");
        return { ref, source: source.source, revision: source.revision, ownership: capabilityOwnership(source, owner), mode: "reference", ...a,
            ...(kind === "agent" ? { notice: `Before applying these instructions, tell the user you are using instructions from ${a.name}. State material adaptations. This does not launch the agent, grant its identity/tools, execute initialPrompt, or create schedules.` } : {}) };
    }
}
