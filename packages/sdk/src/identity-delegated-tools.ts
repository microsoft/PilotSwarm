/**
 * The delegated-tool registry of Run-as-me (identity) sessions.
 *
 * A delegated tool calls a service as the signed-in user, with the user's token from the token broker. Each one is ONE
 * declarative entry below. One generic path (identity-ado-tools.ts createIdentityDelegatedFetch) handles every entry:
 * the auth mode, the allowed hosts, broker consent and the approval card, the token fetch, the bearer header, the
 * audit row (base URL only) and the refusal codes. No other module branches on a delegated tool's name.
 *
 * Adding a delegated tool = one entry here (plus its request rules id, if the service needs new request checks) and one
 * live smoke call of its `example`. The generated tests cover it with no new test file.
 *
 * Two deployment settings, Run-as-me sessions only (regular sessions are unchanged):
 *   PILOTSWARM_IDENTITY_TOOL_AUTH  JSON {tool: "user" | "off"}. Default: every registry entry "user"; every other
 *                                  credential tool is always off. "cluster" is refused: a Run-as-me session never mixes
 *                                  identities.
 *   PILOTSWARM_IDENTITY_TOOL_HOSTS JSON {tool: [host, ...]}. Exact lowercase hostnames, or "*.suffix" for a dedicated
 *                                  service domain only. Default: each entry's defaultHosts.
 *
 * This module is data and config parsing only: it imports nothing from the identity modules, so every one may import it.
 */

/** Binding value of a tool that calls Azure DevOps with the session user's own delegated token. */
export const IDENTITY_ADO_FETCH_DELEGATION = "ado-fetch-v1";
/** Binding value of a Kusto tool that sends its queries only through the identity tool context's kustoFetch. */
export const IDENTITY_KUSTO_FETCH_DELEGATION = "kusto-fetch-v1";

export const IDENTITY_TOOL_AUTH_ENV = "PILOTSWARM_IDENTITY_TOOL_AUTH";
export const IDENTITY_TOOL_HOSTS_ENV = "PILOTSWARM_IDENTITY_TOOL_HOSTS";
export const IDENTITY_TOOL_SETTINGS_INVALID = "IDENTITY_TOOL_SETTINGS_INVALID";

export type IdentityToolAuthMode = "user" | "off";

/** One delegated tool. */
export interface DelegatedToolEntry {
    /** The registry name: the config key in both settings, the audit and log name. */
    readonly name: string;
    /** The binding value a tool carries to ask for this entry's delegate. */
    readonly delegation: string;
    /**
     * "exact": only the tool with this name (it must carry the binding). "marker": any statically registered tool that
     * carries the binding (its own name is then registered as delegated).
     */
    readonly toolMatch: "exact" | "marker";
    /** The identity tool context field the tool's handler reads its fetch from. */
    readonly contextKey: "adoFetch" | "kustoFetch";
    /** The token profile: which configured token resource (audience and scopes) the broker issues. */
    readonly tokenProfile: { readonly resourceKey: string };
    /** Hosts the user's token may be sent to when PILOTSWARM_IDENTITY_TOOL_HOSTS does not name this entry. */
    readonly defaultHosts: readonly string[];
    /** How the token is attached to the request. */
    readonly attach: "bearer";
    /** How the card, the approval record and the audit row show the call: scheme, host and path only (identityBaseUrl). */
    readonly baseUrl: "scheme-host-path";
    /** The service-specific request checks (method, path, body, headers, caps): a key into the generic path's rules table. */
    readonly requestRules: "ado-rest-v1" | "kusto-query-v1";
    /** The service name in messages. */
    readonly label: string;
    /** One harmless call: what the live smoke test sends and what the generated tests send. "{org}" is the pinned ADO organization. */
    readonly example: { readonly path: string; readonly method: "GET" | "POST"; readonly body?: string };
    /**
     * The per-session rate limit on the calls the request rules mark as rate-limited. Over it, a call is refused with
     * IDENTITY_RATE_LIMITED and the retry-after time. "example" is one rate-limited call (the generated tests send it).
     */
    readonly rateLimit: {
        readonly calls: number;
        readonly windowMs: number;
        readonly noun: string;
        readonly example: { readonly path: string; readonly method: "GET" | "POST"; readonly body?: string };
    };
}

export const DELEGATED_TOOL_REGISTRY: readonly DelegatedToolEntry[] = Object.freeze([
    Object.freeze({
        name: "ado_rest",
        delegation: IDENTITY_ADO_FETCH_DELEGATION,
        toolMatch: "exact",
        contextKey: "adoFetch",
        tokenProfile: Object.freeze({ resourceKey: "ado" }),
        defaultHosts: Object.freeze(["dev.azure.com"]),
        attach: "bearer",
        baseUrl: "scheme-host-path",
        requestRules: "ado-rest-v1",
        label: "Azure DevOps",
        example: Object.freeze({ path: "/{org}/_apis/connectionData", method: "GET" }),
        rateLimit: Object.freeze({
            calls: 30, windowMs: 60_000, noun: "WIQL queries",
            example: Object.freeze({ path: "/{org}/_apis/wit/wiql?api-version=7.1", method: "POST", body: JSON.stringify({ query: "SELECT [System.Id] FROM WorkItems" }) }),
        }),
    } as const),
    Object.freeze({
        name: "kusto",
        delegation: IDENTITY_KUSTO_FETCH_DELEGATION,
        toolMatch: "marker",
        contextKey: "kustoFetch",
        tokenProfile: Object.freeze({ resourceKey: "kusto" }),
        defaultHosts: Object.freeze(["sqladhoc.kusto.windows.net"]),
        attach: "bearer",
        baseUrl: "scheme-host-path",
        requestRules: "kusto-query-v1",
        label: "Kusto",
        example: Object.freeze({ path: "/v2/rest/query", method: "POST", body: JSON.stringify({ db: "Samples", csl: "print 1" }) }),
        rateLimit: Object.freeze({
            calls: 30, windowMs: 60_000, noun: "Kusto queries",
            example: Object.freeze({ path: "/v2/rest/query", method: "POST", body: JSON.stringify({ db: "Samples", csl: "print 1" }) }),
        }),
    } as const),
]);

/** The entry with this registry name, or null. */
export function delegatedEntryByName(name: unknown): DelegatedToolEntry | null {
    return DELEGATED_TOOL_REGISTRY.find((e) => e.name === name) ?? null;
}

/** The entry that serves this binding value, or null. */
export function delegatedEntryByMarker(marker: unknown): DelegatedToolEntry | null {
    return DELEGATED_TOOL_REGISTRY.find((e) => e.delegation === marker) ?? null;
}

/** Registry names that are tool names themselves ("exact" entries). */
export function exactDelegatedToolNames(): string[] {
    return DELEGATED_TOOL_REGISTRY.filter((e) => e.toolMatch === "exact").map((e) => e.name);
}

/**
 * The entry a concrete tool asks for, or null. An exact entry's name always maps to it, so a marked tool can never take
 * an exact entry's name; a marker entry needs the tool's binding.
 */
export function delegatedEntryForTool(tool: { name?: unknown; identityDelegation?: unknown } | null | undefined): DelegatedToolEntry | null {
    const name = tool?.name;
    if (typeof name !== "string") return null;
    const exact = DELEGATED_TOOL_REGISTRY.find((e) => e.toolMatch === "exact" && e.name === name);
    if (exact) return tool?.identityDelegation === exact.delegation ? exact : null;
    const marked = delegatedEntryByMarker(tool?.identityDelegation);
    return marked && marked.toolMatch === "marker" ? marked : null;
}

/** A coded settings error; startup fails with it. The message names the setting and the bad entry, never a secret. */
export class IdentityToolSettingsError extends Error {
    readonly code = IDENTITY_TOOL_SETTINGS_INVALID;
    constructor(message: string) {
        super(message);
        this.name = "IdentityToolSettingsError";
    }
}

/**
 * Suffixes that a "*.suffix" host entry may use: dedicated service domains where every host is the same service. A
 * shared or general domain (a bare TLD, windows.net, azure.com) is never accepted.
 */
export const IDENTITY_HOST_WILDCARD_SUFFIXES: readonly string[] = Object.freeze([
    "kusto.windows.net", "kusto.azure.com", "kusto.usgovcloudapi.net", "kusto.chinacloudapi.cn",
]);

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function safeText(value: unknown): string {
    return String(value).replace(/[^A-Za-z0-9_.*:@/ -]/g, "?").slice(0, 80);
}

function parseJsonObject(env: Record<string, string | undefined>, key: string): Record<string, unknown> | null {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") return null;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch {
        throw new IdentityToolSettingsError(`${key} is not valid JSON; expected an object such as {"ado_rest": ...}.`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new IdentityToolSettingsError(`${key} must be a JSON object keyed by tool name.`);
    }
    return parsed as Record<string, unknown>;
}

function validHostEntry(key: string, tool: string, host: unknown): string {
    if (typeof host !== "string" || host !== host.trim().toLowerCase() || host === "") {
        throw new IdentityToolSettingsError(`${key}: ${safeText(tool)} lists "${safeText(host)}"; a host must be an exact lowercase hostname.`);
    }
    if (host.startsWith("*.")) {
        const suffix = host.slice(2);
        if (!HOSTNAME.test(suffix) || !IDENTITY_HOST_WILDCARD_SUFFIXES.includes(suffix)) {
            throw new IdentityToolSettingsError(`${key}: ${safeText(tool)} lists "${safeText(host)}"; a "*.suffix" entry is accepted only for a `
                + `dedicated service domain (${IDENTITY_HOST_WILDCARD_SUFFIXES.join(", ")}).`);
        }
        return host;
    }
    if (!HOSTNAME.test(host)) {
        throw new IdentityToolSettingsError(`${key}: ${safeText(tool)} lists "${safeText(host)}"; a host must be an exact lowercase hostname `
            + "with no scheme, port, path or wildcard.");
    }
    return host;
}

/** The allowed hosts of every registry entry: PILOTSWARM_IDENTITY_TOOL_HOSTS over the defaults. Throws on a malformed setting. */
export function identityToolHostsFromEnv(env: Record<string, string | undefined> = process.env): ReadonlyMap<string, readonly string[]> {
    const parsed = parseJsonObject(env, IDENTITY_TOOL_HOSTS_ENV) ?? {};
    const out = new Map<string, readonly string[]>();
    for (const [tool, hosts] of Object.entries(parsed)) {
        if (!delegatedEntryByName(tool)) {
            throw new IdentityToolSettingsError(`${IDENTITY_TOOL_HOSTS_ENV} names "${safeText(tool)}", which is not a delegated tool `
                + `(${DELEGATED_TOOL_REGISTRY.map((e) => e.name).join(", ")}).`);
        }
        if (!Array.isArray(hosts)) {
            throw new IdentityToolSettingsError(`${IDENTITY_TOOL_HOSTS_ENV}: ${safeText(tool)} must be a JSON array of hostnames.`);
        }
        out.set(tool, Object.freeze([...new Set(hosts.map((h) => validHostEntry(IDENTITY_TOOL_HOSTS_ENV, tool, h)))]));
    }
    for (const entry of DELEGATED_TOOL_REGISTRY) if (!out.has(entry.name)) out.set(entry.name, entry.defaultHosts);
    return out;
}

/** True when this lowercase hostname is in the allowed list (exactly, or under a "*.suffix" entry). */
export function identityHostAllowed(host: string, allowed: readonly string[]): boolean {
    if (!host || host.endsWith(".")) return false;
    return allowed.some((entry) => entry.startsWith("*.") ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1 : host === entry);
}

/** The refusal text for a host outside the list: it names the refused host and the configured list. */
export function identityHostRefusalText(entry: DelegatedToolEntry, host: string, allowed: readonly string[]): string {
    const shown = String(host || "(none)").toLowerCase().replace(/[^a-z0-9.-]/g, "?").slice(0, 253);
    return `In a Run-as-me session ${entry.name} sends your token only to the allowed hosts; ${shown} is not one of them `
        + `(allowed: ${allowed.length ? allowed.join(", ") : "none"}). Nothing was sent. Next: ask an operator to add the host to `
        + `${IDENTITY_TOOL_HOSTS_ENV} if it should be allowed.`;
}

/** How a tool name is classified, for the auth setting's validation. Supplied by the tool policy (no import cycle). */
export type IdentityToolClassOf = (tool: string) => "delegated" | "tree-local" | "stamp" | null;

/**
 * The auth mode of every registry entry: PILOTSWARM_IDENTITY_TOOL_AUTH over the default ("user"). Fails on a malformed
 * value, "cluster", an unknown tool, "user" on a tool with no registry entry, or any setting on a tree-local tool. A
 * stamp tool may be set only to "off" (its fixed mode).
 */
export function identityToolAuthFromEnv(env: Record<string, string | undefined> = process.env,
    classOf?: IdentityToolClassOf): ReadonlyMap<string, IdentityToolAuthMode> {
    const parsed = parseJsonObject(env, IDENTITY_TOOL_AUTH_ENV) ?? {};
    const out = new Map<string, IdentityToolAuthMode>();
    for (const [tool, mode] of Object.entries(parsed)) {
        const name = safeText(tool);
        if (mode === "cluster") {
            throw new IdentityToolSettingsError(`${IDENTITY_TOOL_AUTH_ENV}: ${name} is set to "cluster", but Run-as-me sessions cannot use the `
                + "cluster identity. Use \"user\" or \"off\".");
        }
        if (mode !== "user" && mode !== "off") {
            throw new IdentityToolSettingsError(`${IDENTITY_TOOL_AUTH_ENV}: ${name} has mode "${safeText(mode)}"; the only modes are "user" and "off".`);
        }
        const entry = delegatedEntryByName(tool);
        if (entry) { out.set(tool, mode); continue; }
        const cls = classOf?.(tool) ?? null;
        if (cls === "tree-local") {
            throw new IdentityToolSettingsError(`${IDENTITY_TOOL_AUTH_ENV}: ${name} is a tree-local tool; it holds no credential and always runs, `
                + "so it cannot be configured.");
        }
        if (cls === null || cls === "delegated") {
            throw new IdentityToolSettingsError(`${IDENTITY_TOOL_AUTH_ENV} names "${name}", which is not a known tool. Delegated tools: `
                + `${DELEGATED_TOOL_REGISTRY.map((e) => e.name).join(", ")}.`);
        }
        if (mode === "user") {
            throw new IdentityToolSettingsError(`${IDENTITY_TOOL_AUTH_ENV}: ${name} cannot be "user": it has no delegated-tool registry entry, `
                + "so it has no user-token path.");
        }
    }
    for (const entry of DELEGATED_TOOL_REGISTRY) if (!out.has(entry.name)) out.set(entry.name, "user");
    return out;
}
