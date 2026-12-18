/**
 * What Run-as-me (user-mode) sessions may use, set by the deployment. This is the only module that reads these settings;
 * every feature asks it. Managed (regular) sessions are not affected by any of them.
 *
 * | Env setting                            | Option          | Values                         | Default  |
 * |----------------------------------------|-----------------|--------------------------------|----------|
 * | PILOTSWARM_USER_SESSION_INTERACTION    | interaction     | isolated, open                 | open         |
 * | PILOTSWARM_USER_SESSION_WORKFLOWS      | workflows       | true, false                    | true         |
 * | PILOTSWARM_USER_SESSION_STEP_KINDS     | stepKinds       | comma list of script, agent    | script,agent |
 * | PILOTSWARM_USER_SESSION_CANVAS         | canvas          | true, false                    | true         |
 * | PILOTSWARM_USER_SESSION_CANVAS_SCRIPTS | canvasScripts   | true, false                    | true         |
 * | PILOTSWARM_USER_SESSION_CANVAS_KV      | canvasKv        | true, false                    | true         |
 * | PILOTSWARM_USER_SESSION_CANVAS_APPS    | canvasApps      | true, false                    | true         |
 * | PILOTSWARM_USER_SESSION_FACTS          | facts           | off, on                        | on           |
 *
 * Every default matches regular sessions (unopinionated); a deployment restricts Run-as-me sessions by setting these.
 * With the defaults a Run-as-me tree reaches data shared beyond the tree: canvas KV is shared by every viewer of a
 * canvas, the app catalog by the deployment, and the fact store, graph and skill search are deployment-wide (not
 * user-scoped). A deployment that isolates Run-as-me sessions sets CANVAS_KV=false, CANVAS_APPS=false and FACTS=off.
 *
 * An option given to the worker or portal wins over its env setting. Any other env name that starts with
 * PILOTSWARM_USER_SESSION_, any unknown option key, or a bad value throws USER_SESSION_SETTINGS_INVALID, so the process
 * does not start.
 *
 * Always on, whatever the settings: a session's binding is inherited from its root and cannot change, a tree never mixes
 * bindings, and a user token never leaves the user's tree.
 */

export const USER_SESSION_SETTINGS_INVALID = "USER_SESSION_SETTINGS_INVALID";
/** The refusal of a create that would run a Workflow as you while PILOTSWARM_USER_SESSION_WORKFLOWS is false. */
export const WORKFLOWS_NOT_AS_YOU = "This deployment does not run Workflows as you.";
export const USER_SESSION_SETTING_PREFIX = "PILOTSWARM_USER_SESSION_";

export type UserSessionInteraction = "isolated" | "open";
export const USER_SESSION_STEP_KINDS = ["script", "agent"] as const;
export type UserSessionStepKind = typeof USER_SESSION_STEP_KINDS[number];
/** A string, not a boolean, so a later value (a tree-scoped fact store) needs no rename. */
export const USER_SESSION_FACTS_VALUES = ["off", "on"] as const;
export type UserSessionFacts = typeof USER_SESSION_FACTS_VALUES[number];

export interface UserSessionSettings {
    /** isolated: no interaction across a binding difference (default vs user, or one user tree vs another). open: allowed. */
    readonly interaction: UserSessionInteraction;
    /** Whether user trees run their own Workflows. */
    readonly workflows: boolean;
    /** The Workflow step kinds a user tree may run. Decision and spawn steps never run in a user tree. */
    readonly stepKinds: ReadonlySet<UserSessionStepKind>;
    /** Whether user trees get display-only canvases. */
    readonly canvas: boolean;
    /** Whether a user tree's canvas pages and HTML previews run their own scripts in the portal. */
    readonly canvasScripts: boolean;
    /** Whether user trees may use canvas KV (canvas_kv, and the portal's canvas KV reads and writes). */
    readonly canvasKv: boolean;
    /** Whether user trees may publish and find canvas apps (publish_canvas_app, find_canvas_app). */
    readonly canvasApps: boolean;
    /** Whether user trees reach the fact store, the graph and skill search: off or on. */
    readonly facts: UserSessionFacts;
}

/** The worker and portal option: any subset of the keys, as values or as the env strings. */
export interface UserSessionSettingsOptions {
    interaction?: UserSessionInteraction | string;
    workflows?: boolean | string;
    stepKinds?: readonly string[] | string;
    canvas?: boolean | string;
    canvasScripts?: boolean | string;
    canvasKv?: boolean | string;
    canvasApps?: boolean | string;
    facts?: UserSessionFacts | string;
}

type Key = keyof UserSessionSettingsOptions;
export const USER_SESSION_SETTING_VARIABLES: Readonly<Record<Key, string>> = Object.freeze({
    interaction: "PILOTSWARM_USER_SESSION_INTERACTION",
    workflows: "PILOTSWARM_USER_SESSION_WORKFLOWS",
    stepKinds: "PILOTSWARM_USER_SESSION_STEP_KINDS",
    canvas: "PILOTSWARM_USER_SESSION_CANVAS",
    canvasScripts: "PILOTSWARM_USER_SESSION_CANVAS_SCRIPTS",
    canvasKv: "PILOTSWARM_USER_SESSION_CANVAS_KV",
    canvasApps: "PILOTSWARM_USER_SESSION_CANVAS_APPS",
    facts: "PILOTSWARM_USER_SESSION_FACTS",
});

export const DEFAULT_USER_SESSION_SETTINGS: UserSessionSettings = Object.freeze({
    interaction: "open",
    workflows: true,
    stepKinds: new Set<UserSessionStepKind>(["script", "agent"]),
    canvas: true,
    canvasScripts: true,
    canvasKv: true,
    canvasApps: true,
    facts: "on",
});

function invalid(message: string): Error {
    const error = new Error(`${USER_SESSION_SETTINGS_INVALID}: ${message}`);
    (error as Error & { code: string }).code = USER_SESSION_SETTINGS_INVALID;
    return error;
}

function parseBool(name: string, value: unknown): boolean {
    if (typeof value === "boolean") return value;
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (text === "true") return true;
    if (text === "false") return false;
    throw invalid(`${name} must be true or false, not ${JSON.stringify(value)}.`);
}

function parseInteraction(name: string, value: unknown): UserSessionInteraction {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (text === "isolated" || text === "open") return text;
    throw invalid(`${name} must be isolated or open, not ${JSON.stringify(value)}.`);
}

function parseFacts(name: string, value: unknown): UserSessionFacts {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    if ((USER_SESSION_FACTS_VALUES as readonly string[]).includes(text)) return text as UserSessionFacts;
    throw invalid(`${name} must be ${USER_SESSION_FACTS_VALUES.join(" or ")}, not ${JSON.stringify(value)}.`);
}

function parseStepKinds(name: string, value: unknown): ReadonlySet<UserSessionStepKind> {
    const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
    if (!items) throw invalid(`${name} must be a comma list of ${USER_SESSION_STEP_KINDS.join(", ")}.`);
    const kinds = new Set<UserSessionStepKind>();
    for (const raw of items) {
        const item = typeof raw === "string" ? raw.trim().toLowerCase() : "";
        if (!(USER_SESSION_STEP_KINDS as readonly string[]).includes(item)) {
            throw invalid(`${name} has ${JSON.stringify(raw)}; allowed step kinds are ${USER_SESSION_STEP_KINDS.join(", ")}.`);
        }
        kinds.add(item as UserSessionStepKind);
    }
    if (kinds.size === 0) throw invalid(`${name} is empty; name at least one of ${USER_SESSION_STEP_KINDS.join(", ")}, or turn Workflows off.`);
    return kinds;
}

const PARSERS: Record<Key, (name: string, value: unknown) => unknown> = {
    interaction: parseInteraction,
    workflows: parseBool,
    stepKinds: parseStepKinds,
    canvas: parseBool,
    canvasScripts: parseBool,
    canvasKv: parseBool,
    canvasApps: parseBool,
    facts: parseFacts,
};

/**
 * The settings from `env` and `options` (an option wins over its env setting). Throws USER_SESSION_SETTINGS_INVALID on an
 * unknown PILOTSWARM_USER_SESSION_* name, an unknown option key, or a bad value.
 */
export function parseUserSessionSettings(
    env: Record<string, string | undefined> = process.env,
    options?: UserSessionSettingsOptions | null,
): UserSessionSettings {
    const known = new Set(Object.values(USER_SESSION_SETTING_VARIABLES));
    for (const name of Object.keys(env ?? {})) {
        if (name.startsWith(USER_SESSION_SETTING_PREFIX) && !known.has(name)) {
            throw invalid(`${name} is not a setting. Known settings: ${[...known].join(", ")}.`);
        }
    }
    for (const key of Object.keys(options ?? {})) {
        if (!(key in USER_SESSION_SETTING_VARIABLES)) {
            throw invalid(`userSessionSettings.${key} is not a setting. Known keys: ${Object.keys(USER_SESSION_SETTING_VARIABLES).join(", ")}.`);
        }
    }
    const out: Record<string, unknown> = { ...DEFAULT_USER_SESSION_SETTINGS };
    for (const key of Object.keys(USER_SESSION_SETTING_VARIABLES) as Key[]) {
        const variable = USER_SESSION_SETTING_VARIABLES[key];
        const option = options?.[key];
        if (option !== undefined) out[key] = PARSERS[key](`userSessionSettings.${key}`, option);
        else if (env?.[variable] !== undefined) out[key] = PARSERS[key](variable, env[variable]);
    }
    return Object.freeze(out) as unknown as UserSessionSettings;
}

let configured: UserSessionSettings | null = null;

/** Set this process's settings. The worker and the portal call it once at startup with the parsed settings. */
export function configureUserSessionSettings(settings: UserSessionSettings): UserSessionSettings {
    configured = settings;
    return settings;
}

/** Whether this process's sealed identity registry lists Run-as-me; set by identity-registry.ts (no import cycle). */
let runAsMeProbe: () => boolean = () => false;

/** @internal identity-registry.ts only: how the settings learn whether the sealed registry lists Run-as-me. */
export function setUserSessionSettingsRunAsMeProbe(probe: () => boolean): void {
    runAsMeProbe = probe;
}

/**
 * This process's settings: what startup configured, else parsed from process.env when the sealed identity registry lists
 * Run-as-me (throws when malformed), else the defaults (no Run-as-me session exists to use them).
 */
export function userSessionSettings(): UserSessionSettings {
    configured ??= runAsMeProbe() ? parseUserSessionSettings(process.env) : DEFAULT_USER_SESSION_SETTINGS;
    return configured;
}

/**
 * @internal The registry's seal: the settings for a registry that does (`runAsMe`) or does not list Run-as-me, without
 * reading the registry (it is being sealed). What startup configured wins.
 */
export function userSessionSettingsForSeal(runAsMe: boolean): UserSessionSettings {
    return configured ?? (runAsMe ? parseUserSessionSettings(process.env) : DEFAULT_USER_SESSION_SETTINGS);
}

/** @internal Tests only: forget the configured settings, so the next read parses process.env again. */
export function resetUserSessionSettingsForTests(): void {
    configured = null;
}

/** One side of an interaction: its binding mode, the user it is bound to (user mode) and its tree root. */
export interface InteractionParty {
    /** "default" or "user"; anything else is unknown and permits nothing. */
    identityMode?: string | null;
    /** The stored identity name (CMS 0116), when the row has one; resolved through the identity registry. */
    identityId?: string | null;
    identity?: { provider?: string | null; subject?: string | null } | null;
    rootSessionId?: string | null;
}

function userKey(party: InteractionParty): string | null {
    const provider = party.identity?.provider;
    const subject = party.identity?.subject;
    if (typeof provider !== "string" || typeof subject !== "string" || !provider.trim() || !subject.trim()) return null;
    return JSON.stringify([provider, subject]);
}

function knownParty(party: InteractionParty): boolean {
    if (party.identityMode === "default") return true;
    return party.identityMode === "user" && userKey(party) !== null
        && typeof party.rootSessionId === "string" && party.rootSessionId !== "";
}

/**
 * The interaction rule between two sessions. Two default sessions may interact. Two user sessions of the same user and the
 * same tree may interact. An unknown or malformed side permits nothing. Every other pair (default and user, or two user
 * trees) may interact only when `interaction` is open.
 */
export function sessionInteractionPermits(
    a: InteractionParty,
    b: InteractionParty,
    settings: Pick<UserSessionSettings, "interaction"> = userSessionSettings(),
): boolean {
    if (a.identityMode === "default" && b.identityMode === "default") return true;
    if (!knownParty(a) || !knownParty(b)) return false;
    if (a.identityMode === "user" && b.identityMode === "user" && userKey(a) === userKey(b) && a.rootSessionId === b.rootSessionId) return true;
    return settings.interaction === "open";
}

/** The rule with interaction fixed to isolated: for user-token paths, which never cross a tree whatever the setting. */
export const SAME_TREE_ONLY: Pick<UserSessionSettings, "interaction"> = Object.freeze({ interaction: "isolated" });
