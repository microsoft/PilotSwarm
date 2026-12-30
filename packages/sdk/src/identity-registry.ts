/**
 * Logical identities: the names a session runs under, registered by the deployment's trusted startup code and sealed
 * before plugins, MCP servers or requests load.
 *
 * A deployment calls registerIdentity() once per identity and names its session-interaction rule with
 * registerInteractionPolicy() or declareNoInteractionPolicy(). The worker, the portal and the MCP server seal the
 * registry before they load anything else; a registration after that throws. A deployment that registers nothing gets
 * exactly one identity: the implicit "default", on the worker's own credentials. Only "default" is implicit: every other
 * id, "user" included, exists only when the deployment registers it. A deployment that wants owner-bound sessions registers its
 * owner-bound identity on the owner-token broker with registerIdentity(), next to its own default and interaction rule.
 * The registry is the only switch: no setting turns an owner-bound identity on or off.
 *
 * In this version identities are declarations: the registry decides which identity a new root binds to (discovery and
 * create), whether its tree may be shared, and whether two sessions may interact. Credential dispatch is unchanged: an
 * identity whose provider is neither the worker's own credentials nor the owner-token broker cannot be bound yet.
 */
import { createHash } from "node:crypto";
import { DEFAULT_IDENTITY_MODE, IdentitySessionError, LEGACY_PRIVATE_SHARING_REASON, READ_ONLY_SHARING_REASON, identityPlatformRefusal, type IdentityPlatformStorage, type IdentitySharingLevel, type SessionIdentityMode } from "./identity-base.js";
import { assertNoUserSessionSettings, IMPLICIT_SESSION_INTERACTION } from "./user-session-settings.js";

export const IDENTITY_REGISTRY_INVALID = "IDENTITY_REGISTRY_INVALID";
export const IDENTITY_REGISTRY_SEALED = "IDENTITY_REGISTRY_SEALED";
export const IDENTITY_REGISTRY_MISMATCH = "IDENTITY_REGISTRY_MISMATCH";

/** Fixed wire codes for identity selection (team API contract). */
export const IDENTITY_SELECTOR_INVALID = "IDENTITY_SELECTOR_INVALID";
export const IDENTITY_SELECTOR_CONFLICT = "IDENTITY_SELECTOR_CONFLICT";
export const IDENTITY_NOT_BINDABLE = "IDENTITY_NOT_BINDABLE";
export const IDENTITY_UNAVAILABLE = "IDENTITY_UNAVAILABLE";
export const IDENTITY_BINDING_IMMUTABLE = "IDENTITY_BINDING_IMMUTABLE";
export const IDENTITY_BIND_CHECK_UNAVAILABLE = "IDENTITY_BIND_CHECK_UNAVAILABLE";
/** Storage got a root without its exact registered name and matching built-in pin (a lost or wrong selection). */
export const IDENTITY_BINDING_REQUIRED = "IDENTITY_BINDING_REQUIRED";
/** START-ID: the caller is not the session's owner (caller = canBind principal = owner = credential owner). */
export const IDENTITY_OWNER_MISMATCH = "IDENTITY_OWNER_MISMATCH";
/** START-ID: a verified personal sign-in is required (401), or this connection cannot create on the person's behalf (403 variant). */
export const IDENTITY_USER_AUTHENTICATION_REQUIRED = "IDENTITY_USER_AUTHENTICATION_REQUIRED";
export const BIND_SETUP_REQUIRED = "BIND_SETUP_REQUIRED";
export const BIND_SETUP_FIX = "Contact your administrator, then refresh.";

/** Fixed diagnostic codes of the interaction check. */
export const IDENTITY_INTERACTION_REFUSED = "IDENTITY_INTERACTION_REFUSED";
export const IDENTITY_INTERACTION_UNAVAILABLE = "IDENTITY_INTERACTION_UNAVAILABLE";
export const IDENTITY_PARTY_UNKNOWN = "IDENTITY_PARTY_UNKNOWN";
export const IDENTITY_OWNER_BOUND = "IDENTITY_OWNER_BOUND";
/** A message between two session trees that the cross-tree messaging rule does not allow. */
export const IDENTITY_CROSS_TREE_REFUSED = "IDENTITY_CROSS_TREE_REFUSED";

export const IDENTITY_ERROR_MESSAGES = Object.freeze({
    [IDENTITY_SELECTOR_INVALID]: "The identity selector is not valid.",
    [IDENTITY_SELECTOR_CONFLICT]: "Multiple identity selectors were supplied.",
    [IDENTITY_NOT_BINDABLE]: "This identity is not available for binding.",
    [IDENTITY_UNAVAILABLE]: "Identity setup is incomplete.",
    [IDENTITY_BINDING_IMMUTABLE]: "The session identity cannot be changed.",
    [IDENTITY_BIND_CHECK_UNAVAILABLE]: "Identity selection is temporarily unavailable.",
    [IDENTITY_OWNER_MISMATCH]: "You can create this session only for yourself.",
    [IDENTITY_USER_AUTHENTICATION_REQUIRED]: "A verified user sign-in is required to create this session.",
    [IDENTITY_BINDING_REQUIRED]: "The session has no valid identity binding; nothing was created.",
} as const);

const IDENTITY_ERROR_STATUS: Readonly<Record<keyof typeof IDENTITY_ERROR_MESSAGES, number>> = Object.freeze({
    [IDENTITY_SELECTOR_INVALID]: 400,
    [IDENTITY_SELECTOR_CONFLICT]: 400,
    [IDENTITY_NOT_BINDABLE]: 403,
    [IDENTITY_UNAVAILABLE]: 409,
    [IDENTITY_BINDING_IMMUTABLE]: 409,
    [IDENTITY_BIND_CHECK_UNAVAILABLE]: 503,
    [IDENTITY_OWNER_MISMATCH]: 403,
    [IDENTITY_USER_AUTHENTICATION_REQUIRED]: 401,
    [IDENTITY_BINDING_REQUIRED]: 409,
});

/** The fixed fix of a code, when it has one. */
const IDENTITY_ERROR_FIXES: Readonly<Partial<Record<keyof typeof IDENTITY_ERROR_MESSAGES, string>>> = Object.freeze({
    [IDENTITY_UNAVAILABLE]: BIND_SETUP_FIX,
    [IDENTITY_BINDING_IMMUTABLE]: "Create a new independent session.",
    [IDENTITY_SELECTOR_CONFLICT]: "Send identity alone.",
    [IDENTITY_OWNER_MISMATCH]: "Remove owner overrides and sign in with your own account.",
    [IDENTITY_USER_AUTHENTICATION_REQUIRED]: "Sign in with your own account for this API. For personal MCP, use pilotswarm auth login --api-url with the configured Web API URL.",
});

/** A request that tries to set a session's owner or credentials: IDENTITY_SELECTOR_INVALID with its own fixed text. */
export const IDENTITY_OWNER_OVERRIDE = "owner-override";
/** START-ID variants of IDENTITY_SELECTOR_INVALID: a retired selector, a malformed name, a selector on a child. */
export const IDENTITY_SELECTOR_RETIRED = "retired";
export const IDENTITY_SELECTOR_MALFORMED = "malformed";
export const IDENTITY_SELECTOR_CHILD = "child";
/** START-ID variant of IDENTITY_SELECTOR_INVALID: `identity` on an ordinary create operation (use the named create). */
export const IDENTITY_SELECTOR_ORDINARY_OP = "ordinary-op";
/** START-ID variant of IDENTITY_USER_AUTHENTICATION_REQUIRED: a connection that cannot create on the person's behalf (403). */
export const IDENTITY_USER_AUTH_SERVICE_ONLY = "service-only";

/** Second fixed texts of a code, chosen by name, never by caller text; a variant may carry its own status. */
const IDENTITY_ERROR_VARIANTS: Readonly<Record<string, Readonly<Record<string, { message: string; fix: string; status?: number }>>>> = Object.freeze({
    [IDENTITY_SELECTOR_INVALID]: Object.freeze({
        [IDENTITY_OWNER_OVERRIDE]: Object.freeze({
            message: "The caller cannot set the session owner or credentials.",
            fix: "Send only the logical identity and ordinary create options.",
        }),
        [IDENTITY_SELECTOR_RETIRED]: Object.freeze({ message: "identityMode is not supported.", fix: "Send identity instead." }),
        [IDENTITY_SELECTOR_MALFORMED]: Object.freeze({ message: "Invalid identity selector.", fix: "Supply a nonempty logical name in identity." }),
        [IDENTITY_SELECTOR_CHILD]: Object.freeze({ message: "Child sessions inherit their parent’s identity.", fix: "Omit the identity parameter." }),
        [IDENTITY_SELECTOR_ORDINARY_OP]: Object.freeze({ message: "The identity selector is not accepted on this operation.", fix: "Use the named create operation with identity." }),
    }),
    [IDENTITY_USER_AUTHENTICATION_REQUIRED]: Object.freeze({
        [IDENTITY_USER_AUTH_SERVICE_ONLY]: Object.freeze({
            message: "This connection cannot create a session on your behalf.",
            fix: "Use personal Web API mode with your own Entra login, without a static token or shared HTTP connection.",
            status: 403,
        }),
    }),
});

/**
 * The bind error with its fixed status, code, message and fix (if the code has one). `variant` names one of the code's
 * other fixed texts (IDENTITY_OWNER_OVERRIDE); an unknown variant throws.
 */
export function identityBindError(code: keyof typeof IDENTITY_ERROR_MESSAGES, variant?: string): IdentitySessionError {
    const alternative = variant === undefined ? undefined : IDENTITY_ERROR_VARIANTS[code]?.[variant];
    if (variant !== undefined && !alternative) throw new TypeError(`No fixed variant ${String(variant)} of ${code}.`);
    const error = new IdentitySessionError(alternative?.message ?? IDENTITY_ERROR_MESSAGES[code], code, alternative?.status ?? IDENTITY_ERROR_STATUS[code]);
    const fix = alternative ? alternative.fix : IDENTITY_ERROR_FIXES[code];
    if (fix) Object.defineProperty(error, "fix", { value: fix, enumerable: true });
    if (alternative) Object.defineProperty(error, "variant", { value: variant, enumerable: false });
    return error;
}

/**
 * The identity-mode input of a create, checked before anything else (no compatibility default, admission, provider
 * lookup, row, queue or dispatch): omitted (undefined or null), "default" or "user". Any other value, the retired
 * managed included, is the fixed 400 IDENTITY_SELECTOR_INVALID; it is never read as another mode.
 */
export function assertIdentityModeInput(value: unknown): void {
    if (value === undefined || value === null || value === DEFAULT_IDENTITY_MODE || value === "user") return;
    throw identityBindError(IDENTITY_SELECTOR_INVALID);
}

/**
 * The fixed refusal an identity-selection error stands for, rebuilt from its code and named variant only (never its own
 * text): the variant it carries, or the one whose fixed message it repeats (an error that crossed HTTP keeps its code
 * and message only). Null for any other error.
 */
export function fixedIdentityRefusal(error: unknown): (IdentitySessionError & { fix?: string }) | null {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string" || !Object.hasOwn(IDENTITY_ERROR_MESSAGES, code)) return null;
    const known = code as keyof typeof IDENTITY_ERROR_MESSAGES;
    const variants = IDENTITY_ERROR_VARIANTS[known] ?? {};
    const named = (error as { variant?: unknown }).variant;
    if (typeof named === "string" && Object.hasOwn(variants, named)) return identityBindError(known, named);
    const message = (error as { message?: unknown }).message;
    const matched = Object.entries(variants).find(([, v]) => v.message === message)?.[0];
    return identityBindError(known, matched);
}

/** True for one of the fixed identity-selection errors above. */
export function isIdentityBindError(error: unknown): error is IdentitySessionError & { fix?: string } {
    return error instanceof IdentitySessionError && Object.hasOwn(IDENTITY_ERROR_MESSAGES, error.code);
}

/** Identity ids: 1-40 characters of [a-z0-9-], exact match. */
export const IDENTITY_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
const REFUSAL_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

/** Legacy row sentinels (migration 0129); never registrable (ids have no "@"). The default one's pin target is "default". */
export const LEGACY_DEFAULT_IDENTITY = "@legacy-default";
export const LEGACY_USER_IDENTITY = "@legacy-user";
export const LEGACY_IDENTITY_SENTINELS = Object.freeze([LEGACY_DEFAULT_IDENTITY, LEGACY_USER_IDENTITY] as const);
export type LegacyIdentitySentinel = typeof LEGACY_IDENTITY_SENTINELS[number];

/** Implicit identity of a deployment that registers nothing; the only identity PilotSwarm ever adds itself. */
export const IMPLICIT_IDENTITY_ID = "default";

export interface IdentityTokenProvider {
    readonly id: string;
    getToken(resource: string, ctx?: unknown): Promise<unknown>;
}

function unusedProvider(id: string): IdentityTokenProvider {
    return Object.freeze({
        id,
        async getToken(): Promise<never> {
            throw new IdentitySessionError("This identity provider issues no tokens through the registry in this version.", "IDENTITY_PROVIDER_UNUSED", 500);
        },
    });
}

const AMBIENT_PROVIDER = unusedProvider("ambient");
const OWNER_TOKEN_BROKER_PROVIDER = unusedProvider("owner-token-broker");

/**
 * The worker's own credentials, as tools use them today. An identity is ambient only when it registers this exact
 * object; a provider with the same id, or any other look-alike, is not ambient.
 */
export function ambientProvider(): IdentityTokenProvider {
    return AMBIENT_PROVIDER;
}

/** The owner-token broker that today's owner-bound sessions use (delegated, owner-bound). Exact object, as above. */
export function ownerTokenBrokerProvider(): IdentityTokenProvider {
    return OWNER_TOKEN_BROKER_PROVIDER;
}

export type IdentityProviderKind = "ambient" | "owner-token-broker" | "custom";

export function identityProviderKind(provider: unknown): IdentityProviderKind {
    if (provider === AMBIENT_PROVIDER) return "ambient";
    if (provider === OWNER_TOKEN_BROKER_PROVIDER) return "owner-token-broker";
    return "custom";
}

/** The verified caller, from authenticated ingress; never from request arguments. */
export interface IdentityBindPrincipal {
    readonly provider: string;
    readonly subject: string;
}

export interface IdentityBindContext {
    /** Where the request came in. */
    readonly surface: "portal" | "rest" | "rpc" | "mcp" | "sdk" | "worker";
    /** Which create route, or "discovery". */
    readonly route: "generic" | "agent" | "workflow" | "discovery";
    readonly agentName?: string;
    /**
     * Set by the serving surface from the caller's verified credential only (never from a request header or body):
     * the calling client is a restricted one, or could not be established. Such a caller never sees, binds or creates
     * an owner-bound identity: discovery omits them without a trace, and bind and create give the unknown-identity 403.
     */
    readonly restrictedClient?: boolean;
    /**
     * REQ16 (team/owner/req/asme-visibility-rule): a person signed in for this request. Only the portal sets it, from the
     * verified credential (auth/client-restriction.js personSignedIn); every other surface leaves it unset (no person).
     */
    readonly personSignedIn?: boolean;
}

/**
 * REQ16: the one picker context, for every picker and for list_logical_identities. an owner-bound identity (any owner-bound identity) is
 * shown only where a person signed in: anything but a signed-in person is a restricted caller here.
 */
export function discoveryContext(surface: IdentityBindContext["surface"], personSignedIn: unknown): IdentityBindContext {
    return { surface, route: "discovery", restrictedClient: personSignedIn !== true };
}

/** REQ16: a root's stored record (migration 0127): its surface, and a person only where the portal verified one. */
export interface RootBindRecord {
    readonly surface: IdentityBindContext["surface"];
    readonly personSignedIn: boolean;
}

/** The record a root's create stores from its verified create context. Only the portal can say a person signed in. */
export function rootBindRecord(ctx: Pick<IdentityBindContext, "surface" | "personSignedIn">): RootBindRecord {
    return { surface: ctx.surface, personSignedIn: ctx.surface === "portal" && ctx.personSignedIn === true };
}

export type IdentityBindPrerequisiteResult = { ok: true } | { ok: false; code: typeof BIND_SETUP_REQUIRED };

/**
 * What sessions bound to an identity may use, declared in its registration (`policy.features`). A key left out takes the
 * regular-session behaviour, except canvasScripts: canvas pages and HTML previews run their own scripts only when the
 * registration says `canvasScripts: true`; otherwise they are shown as source text.
 */
export interface IdentityFeaturePolicy {
    /** Whether the tree runs its own Workflows. Default true. */
    workflows?: boolean;
    /** Whether the tree gets display-only canvases. Default true. */
    canvas?: boolean;
    /** Whether the tree's canvas pages and HTML previews run their own scripts. Default false: needs an explicit true. */
    canvasScripts?: boolean;
    /**
     * Whether the tree's canvases take page actions (responseContract, [canvas-action] messages) and reach session files
     * and declared commands. Default true, except for an owner-bound identity: a page there would act with the owner's
     * sign-in, so it needs an explicit true.
     */
    canvasActions?: boolean;
    /** Whether the tree may use canvas KV (canvas_kv and the portal's canvas KV reads and writes). Default true. */
    canvasKv?: boolean;
    /** Whether the tree may publish and find canvas apps. Default true. */
    canvasApps?: boolean;
    /** Whether the tree reaches the fact store, the graph and skill search. Default "on". */
    facts?: "on" | "off";
}

/** An identity's effective feature policy: every key decided. */
export type IdentityFeatures = Readonly<Required<IdentityFeaturePolicy>>;

/** The policy of a registered identity that declares no features (an owner-bound one has canvasActions false). */
export const DEFAULT_IDENTITY_FEATURES: IdentityFeatures = Object.freeze({
    workflows: true, canvas: true, canvasScripts: false, canvasActions: true, canvasKv: true, canvasApps: true, facts: "on",
});

/** The policy of a session whose identity does not resolve (or cannot be read): nothing. */
export const RESTRICTIVE_IDENTITY_FEATURES: IdentityFeatures = Object.freeze({
    workflows: false, canvas: false, canvasScripts: false, canvasActions: false, canvasKv: false, canvasApps: false, facts: "off",
});

/** The implicit { default } (nothing registered): PilotSwarm's own registration, with today's regular sessions' behaviour. */
const IMPLICIT_IDENTITY_FEATURES: IdentityFeatures = Object.freeze({ ...DEFAULT_IDENTITY_FEATURES, canvasScripts: true });

const FEATURE_KEYS = Object.keys(DEFAULT_IDENTITY_FEATURES) as (keyof IdentityFeatures)[];
/** The value of each feature that restricts nothing. */
const PERMISSIVE_FEATURE: Readonly<Record<keyof IdentityFeatures, boolean | string>> = Object.freeze({
    workflows: true, canvas: true, canvasScripts: true, canvasActions: true, canvasKv: true, canvasApps: true, facts: "on",
});

/**
 * ASME-DELEAK 3a-2 (O2): the session policy a registration may declare as one complete `policy.session` block. Each key
 * maps to its allowed values; the key names exist only here (IDENTITY_POLICY_SESSION_KEYS is derived from it), so a
 * rename is a one-line change. Validated at registration; no runtime consumer reads the block yet (O1/O3 pending).
 */
const IDENTITY_POLICY_SESSION_SCHEMA = Object.freeze({
    nativeSubagents: Object.freeze([true, false]),
    customAgents: Object.freeze([true, false]),
    fileHooks: Object.freeze([true, false]),
    teardownResume: Object.freeze([true, false]),
    skills: Object.freeze(["any", "byName"]),
    workflowBinding: Object.freeze([true, false]),
    agents: Object.freeze(["any", "eligible"]),
} as const);

/** The regular session: what a session does when nothing restricts it (explicit regular declares exactly these). */
export const REGULAR_SESSION_POLICY = Object.freeze({
    nativeSubagents: true, customAgents: true, fileHooks: true, teardownResume: true, skills: "any", workflowBinding: true, agents: "any",
} as const);

/**
 * The session of a registration on the legacy contract that today's hub restricts (owner-bound on the owner-token broker):
 * today's restrictions, frozen at seal for that exact identity (O3, ASME-3A2-1).
 */
export const LEGACY_RESTRICTED_SESSION_POLICY = Object.freeze({
    nativeSubagents: false, customAgents: false, fileHooks: false, teardownResume: false, skills: "byName", workflowBinding: false,
    agents: "eligible",
} as const);

/** The keys of a complete `policy.session` block, in declaration order. */
export const IDENTITY_POLICY_SESSION_KEYS: readonly (keyof typeof IDENTITY_POLICY_SESSION_SCHEMA)[] =
    Object.freeze(Object.keys(IDENTITY_POLICY_SESSION_SCHEMA) as (keyof typeof IDENTITY_POLICY_SESSION_SCHEMA)[]);

/** A complete `policy.session` block: every key of IDENTITY_POLICY_SESSION_KEYS, each with one of its allowed values. */
export type IdentitySessionPolicy = {
    readonly [K in keyof typeof IDENTITY_POLICY_SESSION_SCHEMA]: (typeof IDENTITY_POLICY_SESSION_SCHEMA)[K][number];
};

export interface IdentityPolicy {
    /** New roots record the creating principal as owner; only that principal reaches the tree. */
    ownerBound?: boolean;
    /**
     * What this identity's sessions may be shared for. "private": never shared or widened. "read": to read only.
     * "allowed" (the default): to read and write. An owner-bound identity must name one, and its sessions start private:
     * with "allowed", a person its owner gives write access can make the session use the owner's sign-in.
     */
    sharing?: IdentitySharingLevel;
    /**
     * Private and read-only policies: the plain text shown to a viewer who may see the session when a share is refused
     * (1-240 characters, no control characters or interpolation markers). Omitted: a built-in reason. Display only.
     */
    sharingDisabledReason?: string;
    /** What this identity's sessions may use (IdentityFeaturePolicy). Absent: DEFAULT_IDENTITY_FEATURES. */
    features?: IdentityFeaturePolicy;
    /** 3a-2: the complete session policy block (every key of IDENTITY_POLICY_SESSION_KEYS). Validated only, not yet read. */
    session?: IdentitySessionPolicy;
    /** Who may bind a new root to this identity. Absent: anyone ordinary authorization admits. Must return a boolean. */
    canBind?: (principal: IdentityBindPrincipal | null, ctx: IdentityBindContext) => boolean;
    /** A trusted local check of a prerequisite without which the binding cannot be stored. Never reads tokens or grants. */
    bindPrerequisite?: (principal: IdentityBindPrincipal | null, ctx: IdentityBindContext) => IdentityBindPrerequisiteResult;
    /** Deployment data for later enforcement hooks; opaque to PilotSwarm. */
    [deploymentData: string]: unknown;
}

export interface IdentityRegistration {
    id: string;
    label: string;
    /** Optional one-line display text for pickers (trimmed, 1-200 characters, no control characters). Display only. */
    description?: string;
    /**
     * Optional lines a picker shows when this identity is chosen, for example limits a person should know before they
     * start (1-6 lines, each trimmed, 1-200 characters, no control characters). The deployment's wording; display only.
     */
    notice?: readonly string[];
    provider: IdentityTokenProvider;
    default?: boolean;
    policy?: IdentityPolicy;
}

export interface RegisteredIdentity {
    readonly id: string;
    readonly label: string;
    /** Present only when the registration gave one, trimmed. */
    readonly description?: string;
    /** Present only when the registration gave one, each line trimmed. */
    readonly notice?: readonly string[];
    readonly default: boolean;
    readonly provider: IdentityTokenProvider;
    readonly providerKind: IdentityProviderKind;
    readonly ownerBound: boolean;
    readonly sharing: IdentitySharingLevel;
    /** The reason a viewer sees when a share is refused: null when the identity refuses none ("allowed"). */
    readonly sharingReason: string | null;
    /** The effective feature policy: the registration's policy.features over DEFAULT_IDENTITY_FEATURES. */
    readonly features: IdentityFeatures;
    /**
     * 3a-2: the effective session policy, frozen at seal. "declared": the registration's complete policy.session block.
     * "legacy": no block (genuine omission); today's restrictions when `legacyRestricted`, else the regular session.
     */
    readonly session: IdentitySessionPolicy;
    readonly sessionContract: "declared" | "legacy";
    /** Legacy contract only: today's hub restricted this registration (owner-bound on the owner-token broker), frozen at seal. */
    readonly legacyRestricted: boolean;
    readonly policy: Readonly<IdentityPolicy>;
}

/**
 * A stored tree's identity, resolved by its exact registered name and its provider pin. Ids and non-secret keys only;
 * no class or capability: what the identity may do is declared per exact name, and how it gets credentials is its
 * provider's behaviour.
 */
export interface IdentityBinding {
    readonly id: string;
    readonly label: string;
    /** The registered identity's provider binding key (identityProviderBindingKey). */
    readonly providerKey: string;
}

/** One side of an interaction, from authenticated ingress and persisted state; never from caller fields. */
export interface InteractionPartyRef {
    /** Registered identity id, or null when the session's identity is unknown. */
    readonly identity: string | null;
    readonly rootSessionId: string | null;
    /** The acting principal (a person) or the owner binding of the session; null for a session with neither. */
    readonly principal: IdentityBindPrincipal | null;
    /** Session id of the party, when it is a session. */
    readonly sessionId?: string | null;
}

export const INTERACTION_KINDS = Object.freeze(["see", "send", "request", "response", "input", "spawn", "resume", "control"] as const);
export type InteractionKind = typeof INTERACTION_KINDS[number];
/** Kinds that drive (or can start or resume work in) the target tree. "response" counts when it can start work. */
const DRIVING_KINDS: ReadonlySet<string> = new Set(["send", "request", "response", "input", "spawn", "resume", "control"]);

export interface InteractionRuleParty {
    readonly identity: string;
    readonly rootSessionId: string | null;
    readonly principal: IdentityBindPrincipal | null;
    readonly ownerBound: boolean;
}

export type InteractionRuleResult = "allow" | { refuse: string };
export type InteractionRule = (caller: InteractionRuleParty, target: InteractionRuleParty, kind: InteractionKind) => InteractionRuleResult;

export type InteractionDecision = { allow: true } | { allow: false; code: string; fixed: string };

/** The two logical identities of a message between different session trees (sender first). Ids only. */
export interface CrossTreeMessageParties {
    readonly senderIdentityId: string;
    readonly targetIdentityId: string;
}
/** The deployment's cross-tree messaging rule: true allows. Without one, only default -> default crosses trees. */
export type CrossTreeMessagePredicate = (parties: CrossTreeMessageParties) => boolean;
/** Kinds the cross-tree messaging step applies to: everything that carries a message or input into another session. */
const MESSAGE_KINDS: ReadonlySet<string> = new Set(["send", "request", "response", "input"]);

export interface ListBindableIdentitiesResult {
    identities: Array<{ id: string; label: string; default: boolean; description?: string; notice?: readonly string[]; sandbox?: false }
        | { id: string; label: string; default: boolean; description?: string; notice?: readonly string[]; sandbox?: false; available: false; unavailableReason: typeof BIND_SETUP_REQUIRED; fix: typeof BIND_SETUP_FIX }>;
}

/** Selectors a create request may carry. Only presence counts: an omitted field is not false. */
export interface IdentitySelection {
    identityId?: unknown;
    /** @deprecated compatibility selector: "default" | "user". Any other value (the old managed included) is refused. */
    identityMode?: unknown;
}

export interface SealedIdentityRegistry {
    /** sha256 over the sealed configuration, including the callables' source. */
    readonly fingerprint: string;
    /** True when the deployment registered no identity of its own: exactly the implicit { default }. */
    readonly implicit: boolean;
    /** rule: a registered rule; none: declared absence, or the implicit { default } (which has no pair to decide). */
    readonly interactionMode: "rule" | "none";
    ids(): string[];
    get(id: unknown): RegisteredIdentity | null;
    defaultIdentity(): RegisteredIdentity;
    /** The identity a legacy sentinel maps to before the CMS pin is read; null when there is no single compatible one. */
    legacyCandidate(sentinel: LegacyIdentitySentinel): RegisteredIdentity | null;
    /** The compatibility projection: owner-token broker identities are "user", everything else "default". */
    projectedMode(id: string): SessionIdentityMode;
    /**
     * The binding of a stored name under its provider pin, or null: an unknown, malformed or sentinel name, a custom
     * provider (binding disabled), or a pin that is not exactly the identity's built-in provider key (missing, legacy,
     * custom or another provider's). Never falls back to another identity.
     */
    bindingOf(name: unknown, providerPin: unknown): IdentityBinding | null;
    listBindable(principal: IdentityBindPrincipal | null, ctx: IdentityBindContext): ListBindableIdentitiesResult;
    /**
     * The identity a create binds to, bind-checked. `bindCheck: false` resolves the target only (syntax, unknown,
     * conflict), for an early route decision; the authoritative create boundary always checks.
     */
    resolveCreate(selection: IdentitySelection, principal: IdentityBindPrincipal | null, ctx: IdentityBindContext,
        opts?: { legacyPins?: LegacyIdentityPins | null; bindCheck?: boolean }): RegisteredIdentity;
    /** F2, then F3, then F4 (cross-tree messages), then the sealed rule. */
    interaction(caller: InteractionPartyRef, target: InteractionPartyRef, kind: InteractionKind): InteractionDecision;
}

/** The registry as consumers read it: names and bindings, with no session mode and no identity class. */
export type IdentityLookup = Readonly<Pick<SealedIdentityRegistry, "fingerprint" | "implicit" | "interactionMode" | "ids" | "get"
    | "defaultIdentity" | "bindingOf" | "listBindable" | "resolveCreate" | "interaction">>;

/** CMS-recorded mapping of legacy sentinels to registered identity ids (migration 0129 pin rule). */
export type LegacyIdentityPins = Readonly<Partial<Record<LegacyIdentitySentinel, string | null>>>;

function invalid(message: string): IdentitySessionError {
    return new IdentitySessionError(`${IDENTITY_REGISTRY_INVALID}: ${message}`, IDENTITY_REGISTRY_INVALID, 500);
}

function sealedError(): IdentitySessionError {
    return new IdentitySessionError(`${IDENTITY_REGISTRY_SEALED}: identities and the interaction rule are sealed at startup; register them before the worker, portal or MCP server starts.`, IDENTITY_REGISTRY_SEALED, 500);
}

type InteractionDeclaration = { kind: "rule"; rule: InteractionRule; codes: ReadonlySet<string>; version: string; canMessage?: CrossTreeMessagePredicate } | { kind: "none" };

interface PendingState {
    identities: IdentityRegistration[];
    interaction: InteractionDeclaration | null;
    /** configureDefaultIdentity(): the implicit default's display label (trimmed); null keeps the neutral label. */
    defaultLabel: string | null;
}

/** The implicit default's label when the deployment does not configure one. */
export const IMPLICIT_IDENTITY_LABEL = "Default";

function emptyPending(): PendingState {
    return { identities: [], interaction: null, defaultLabel: null };
}

let pending: PendingState = emptyPending();
let sealed: SealedIdentityRegistry | null = null;
/** A registration that failed: the startup cannot seal, even if the caller caught the error (latched). */
let registrationFailure: string | null = null;

function latched<T>(fn: () => T): T {
    try {
        return fn();
    } catch (error) {
        if ((error as { code?: unknown })?.code === IDENTITY_REGISTRY_INVALID) registrationFailure ??= (error as Error).message;
        throw error;
    }
}

function checkRegistrationShape(reg: IdentityRegistration): void {
    if (!reg || typeof reg !== "object") throw invalid("an identity registration must be an object.");
    if (typeof reg.id !== "string" || !IDENTITY_ID_PATTERN.test(reg.id)) throw invalid(`identity id ${JSON.stringify((reg as any).id)} must be 1-40 characters of [a-z0-9-].`);
    if (RESERVED_IDENTITY_IDS.has(reg.id)) throw invalid(`identity id ${reg.id} is reserved: a tool's runAs "inherit" must stay unambiguous, and "none" is a retired selector.`);
    if (typeof reg.label !== "string" || !reg.label.trim() || reg.label.length > 80) throw invalid(`identity ${reg.id} needs a label of 1-80 characters.`);
    if (reg.description !== undefined) {
        const text = typeof reg.description === "string" ? reg.description.trim() : null;
        // eslint-disable-next-line no-control-regex
        if (text === null || text.length < 1 || text.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(text)) {
            throw invalid(`identity ${reg.id}: description must be text of 1-200 characters without control characters.`);
        }
    }
    if (reg.notice !== undefined) {
        const lines: unknown[] | null = Array.isArray(reg.notice) ? [...reg.notice] : null;
        // eslint-disable-next-line no-control-regex
        const valid = (line: unknown) => typeof line === "string" && line.trim() !== "" && line.trim().length <= 200 && !/[\u0000-\u001f\u007f-\u009f]/.test(line);
        if (!lines || lines.length < 1 || lines.length > 6 || !lines.every(valid)) {
            throw invalid(`identity ${reg.id}: notice must be 1-6 lines of 1-200 characters without control characters.`);
        }
    }
    const provider = reg.provider as unknown;
    if (identityProviderKind(provider) === "custom") {
        const p = provider as Partial<IdentityTokenProvider> | null;
        if (!p || typeof p !== "object" || typeof p.id !== "string" || !p.id || typeof p.getToken !== "function") {
            throw invalid(`identity ${reg.id} needs a provider: ambientProvider(), ownerTokenBrokerProvider() or { id, getToken }.`);
        }
    }
    if (reg.default !== undefined && typeof reg.default !== "boolean") throw invalid(`identity ${reg.id}: default must be a boolean.`);
    const policy = reg.policy;
    if (policy !== undefined && (policy === null || typeof policy !== "object" || Array.isArray(policy))) throw invalid(`identity ${reg.id}: policy must be an object.`);
    if (policy?.ownerBound !== undefined && typeof policy.ownerBound !== "boolean") throw invalid(`identity ${reg.id}: policy.ownerBound must be a boolean.`);
    if (policy?.sharing !== undefined && !SHARING_LEVELS.includes(policy.sharing)) {
        throw invalid(`identity ${reg.id}: policy.sharing must be "private", "read" or "allowed".`);
    }
    if (policy?.sharingDisabledReason !== undefined) checkSharingDisabledReason(reg.id, policy);
    if (policy?.features !== undefined) checkFeaturePolicy(reg.id, policy.features);
    if (policy !== undefined && Object.hasOwn(policy, "session")) checkSessionPolicy(reg.id, policy.session);
    if (policy?.canBind !== undefined && typeof policy.canBind !== "function") throw invalid(`identity ${reg.id}: policy.canBind must be a function.`);
    if (policy?.bindPrerequisite !== undefined && typeof policy.bindPrerequisite !== "function") {
        throw invalid(`identity ${reg.id}: policy.bindPrerequisite must be a function.`);
    }
}

function checkFeaturePolicy(id: string, features: unknown): void {
    if (features === null || typeof features !== "object" || Array.isArray(features)) throw invalid(`identity ${id}: policy.features must be an object.`);
    for (const key of Object.keys(features)) {
        if (!(FEATURE_KEYS as string[]).includes(key)) {
            throw invalid(`identity ${id}: policy.features.${key} is not a feature. Known features: ${FEATURE_KEYS.join(", ")}.`);
        }
        const value = (features as Record<string, unknown>)[key];
        if (key === "facts" ? value !== "on" && value !== "off" : typeof value !== "boolean") {
            throw invalid(`identity ${id}: policy.features.${key} must be ${key === "facts" ? '"on" or "off"' : "a boolean"}.`);
        }
    }
}

/**
 * A `policy.session` block must be an object holding exactly the keys of IDENTITY_POLICY_SESSION_KEYS, each with an allowed
 * value. The refusal names the identity and the keys only: a configured value is never echoed.
 */
function checkSessionPolicy(id: string, session: unknown): void {
    if (session === null || typeof session !== "object" || Array.isArray(session)) {
        throw invalid(`identity ${id}: policy.session must be an object with every key of ${IDENTITY_POLICY_SESSION_KEYS.join(", ")}.`);
    }
    const keys = Object.keys(session);
    const unknown = keys.filter((key) => !(IDENTITY_POLICY_SESSION_KEYS as readonly string[]).includes(key));
    if (unknown.length) {
        throw invalid(`identity ${id}: policy.session has unknown key(s) ${unknown.join(", ")}. Known keys: ${IDENTITY_POLICY_SESSION_KEYS.join(", ")}.`);
    }
    const missing = IDENTITY_POLICY_SESSION_KEYS.filter((key) => !keys.includes(key));
    if (missing.length) {
        throw invalid(`identity ${id}: policy.session is incomplete; missing key(s) ${missing.join(", ")}. Declare every key.`);
    }
    const wrong = IDENTITY_POLICY_SESSION_KEYS.filter((key) =>
        !(IDENTITY_POLICY_SESSION_SCHEMA[key] as readonly unknown[]).includes((session as Record<string, unknown>)[key]));
    if (wrong.length) {
        throw invalid(`identity ${id}: policy.session has a value of the wrong type or outside its allowed values for key(s) ${wrong.join(", ")}.`);
    }
}

const SHARING_LEVELS: readonly unknown[] = ["private", "read", "allowed"];

/** Template and format markers a reason must not hold: ${…}, {{…}}, printf %x and $NAME (Developer default pending Architect, Q6). */
const SHARING_REASON_INTERPOLATION = /\$\{|\{\{|\}\}|%[sdifjoO%]|\$[A-Za-z_]/;
const SHARING_REASON_MAX = 240;

function checkSharingDisabledReason(id: string, policy: IdentityPolicy): void {
    const value = policy.sharingDisabledReason as unknown;
    const text = typeof value === "string" ? value.trim() : null;
    // eslint-disable-next-line no-control-regex
    if (text === null || text.length < 1 || text.length > SHARING_REASON_MAX || /[\u0000-\u001f\u007f-\u009f]/.test(text)
        || SHARING_REASON_INTERPOLATION.test(text)) {
        throw invalid(`identity ${id}: policy.sharingDisabledReason must be plain text of 1-${SHARING_REASON_MAX} characters without control characters or interpolation.`);
    }
    if (policy.sharing !== "private" && policy.sharing !== "read") throw invalid(`identity ${id}: policy.sharingDisabledReason is only for sharing: "private" or "read".`);
}

/** Register one identity. Trusted startup code only; throws once the registry is sealed. */
export function registerIdentity(reg: IdentityRegistration): void {
    if (sealed) throw sealedError();
    assertNoUserSessionSettings(process.env);
    latched(() => {
        checkRegistrationShape(reg);
        if (pending.identities.some((existing) => existing.id === reg.id)) throw invalid(`identity ${reg.id} is registered twice.`);
        pending.identities.push({ ...reg, policy: reg.policy ? { ...reg.policy } : undefined });
    });
}

export interface DefaultIdentityConfiguration {
    /** Display label of the implicit default identity: trimmed, 1-80 characters, no control characters. */
    label: string;
}

/**
 * Set the display label of the implicit "default" identity (for example "Shared"). Trusted startup code only, once,
 * before the registry seals; a call after that throws IDENTITY_REGISTRY_SEALED. Display only: it confers no authority and
 * changes no bind, visibility or interaction decision. Like a registered identity's label it is part of the configuration
 * fingerprint. Without it the label is "Default".
 *
 * It labels only the implicit default: a deployment that registers its own identities with registerIdentity() gives its
 * default identity a label there, and calling this as well refuses (IDENTITY_REGISTRY_INVALID, now or at seal). An invalid
 * label is IDENTITY_REGISTRY_INVALID and, like a failed registration, stops the startup from sealing.
 */
export function configureDefaultIdentity(config: DefaultIdentityConfiguration): void {
    if (sealed) throw sealedError();
    latched(() => {
        const label = config && typeof config === "object" && !Array.isArray(config) && typeof config.label === "string" ? config.label.trim() : null;
        // eslint-disable-next-line no-control-regex
        if (label === null || label.length < 1 || label.length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(label)) {
            throw invalid("configureDefaultIdentity() needs { label }: text of 1-80 characters without control characters.");
        }
        if (pending.defaultLabel !== null) throw invalid("the default identity label is configured twice.");
        if (pending.identities.length > 0) throw implicitOnlyLabel();
        pending.defaultLabel = label;
    });
}

function implicitOnlyLabel(): IdentitySessionError {
    return invalid("configureDefaultIdentity() labels only the implicit default identity; a deployment that registers its own identities sets its default's label with registerIdentity().");
}

/**
 * Register the deployment's session-interaction rule, with the closed table of refusal codes it may return. Called once,
 * or declareNoInteractionPolicy() instead; never both. `canMessage` decides messages between different session trees
 * (send, request, response, input); without it only default -> default crosses trees.
 */
export function registerInteractionPolicy(rule: InteractionRule, opts: { refusalCodes: readonly string[]; version: string; canMessage?: CrossTreeMessagePredicate }): void {
    if (sealed) throw sealedError();
    latched(() => {
        if (pending.interaction) throw invalid("the interaction rule is declared twice.");
        if (typeof rule !== "function") throw invalid("the interaction rule must be a function.");
        const codes = opts?.refusalCodes;
        if (!Array.isArray(codes) || codes.length === 0 || codes.some((code) => typeof code !== "string" || !REFUSAL_CODE_PATTERN.test(code))) {
            throw invalid("the interaction rule needs refusalCodes: a non-empty list of codes like EXAMPLE_REFUSED.");
        }
        // The rule's code cannot show the configuration it captured: the deployment names that version, and a change
        // of either is a different identity configuration (fingerprint).
        if (typeof opts?.version !== "string" || !opts.version.trim() || opts.version.length > 200) {
            throw invalid("the interaction rule needs a version: a non-empty string naming its effective configuration.");
        }
        if (opts.canMessage !== undefined && typeof opts.canMessage !== "function") {
            throw invalid("canMessage must be a function of { senderIdentityId, targetIdentityId }.");
        }
        pending.interaction = { kind: "rule", rule, codes: new Set(codes), version: opts.version, ...(opts.canMessage ? { canMessage: opts.canMessage } : {}) };
    });
}

/** Declare, on purpose, that this deployment has no extra pair rule. Ordinary authorization and F2-F3 still apply. */
export function declareNoInteractionPolicy(): void {
    if (sealed) throw sealedError();
    latched(() => {
        if (pending.interaction) throw invalid("the interaction rule is declared twice.");
        pending.interaction = { kind: "none" };
    });
}

function signedIn(principal: IdentityBindPrincipal | null | undefined): boolean {
    return typeof principal?.provider === "string" && principal.provider.trim() !== ""
        && typeof principal?.subject === "string" && principal.subject.trim() !== "";
}

function freezeIdentity(reg: IdentityRegistration, implicitFeatures?: IdentityFeatures): RegisteredIdentity {
    const declared = reg.policy?.features;
    const session = reg.policy?.session;
    const policy = Object.freeze({ ...(reg.policy ?? {}), ...(declared ? { features: Object.freeze({ ...declared }) } : {}),
        ...(session ? { session: Object.freeze({ ...session }) } : {}) });
    const features: IdentityFeatures = implicitFeatures ?? Object.freeze({ ...DEFAULT_IDENTITY_FEATURES, canvasActions: policy.ownerBound !== true, ...(declared ?? {}) });
    // 3a-2: the session contract, frozen here once. Only a genuine omission of the block takes the legacy contract.
    const declaredSession = policy.session !== undefined;
    const legacyRestricted = !declaredSession && policy.ownerBound === true && identityProviderKind(reg.provider) === "owner-token-broker";
    const sessionPolicy: IdentitySessionPolicy = declaredSession ? policy.session as IdentitySessionPolicy
        : legacyRestricted ? LEGACY_RESTRICTED_SESSION_POLICY : REGULAR_SESSION_POLICY;
    return Object.freeze({
        id: reg.id,
        label: reg.label,
        ...(typeof reg.description === "string" ? { description: reg.description.trim() } : {}),
        ...(reg.notice !== undefined ? { notice: Object.freeze(reg.notice.map((line) => line.trim())) } : {}),
        default: reg.default === true,
        provider: reg.provider,
        providerKind: identityProviderKind(reg.provider),
        ownerBound: policy.ownerBound === true,
        sharing: policy.sharing ?? "allowed",
        sharingReason: policy.sharing === "private" || policy.sharing === "read"
            ? (typeof policy.sharingDisabledReason === "string" ? policy.sharingDisabledReason.trim()
                : policy.sharing === "read" ? READ_ONLY_SHARING_REASON : LEGACY_PRIVATE_SHARING_REASON)
            : null,
        features,
        session: sessionPolicy,
        sessionContract: declaredSession ? "declared" as const : "legacy" as const,
        legacyRestricted,
        policy,
    });
}

function fnSource(fn: unknown): string | null {
    return typeof fn === "function" ? Function.prototype.toString.call(fn) : null;
}

/** The shape of a provider binding key a session tree is pinned to (CMS 0121). Legacy keys only come from the migration. */
export const IDENTITY_BINDING_KEY_PATTERN = /^(ambient|owner-token-broker|custom:[0-9a-f]{64})$/;
/** A proven legacy key: written by migration 0127 for a row that predates it, from the row's stored mode. */
export const IDENTITY_LEGACY_BINDING_KEY_PATTERN = /^legacy:(ambient|owner-token-broker)$/;

/**
 * The provider binding key of a registered identity: a stable, non-secret name of its credential provider only.
 * "ambient" and "owner-token-broker" for the built-in providers; for a custom provider "custom:" plus the sha256 of its
 * id and its getToken source (the same inputs the fingerprint uses). Label, sharing and policy are not part of it, so
 * only a provider change changes the key. A session tree is pinned to it at root creation (requirement 2).
 */
export function identityProviderBindingKey(identity: Pick<RegisteredIdentity, "provider" | "providerKind">): string {
    if (identity.providerKind !== "custom") return identity.providerKind;
    const digest = createHash("sha256")
        .update(JSON.stringify(["custom", identity.provider.id, fnSource(identity.provider.getToken)]))
        .digest("hex");
    return `custom:${digest}`;
}

/**
 * Whether a stored provider pin binds this identity: only the exact key of its own built-in provider ("ambient" or
 * "owner-token-broker"). Custom provider binding stays disabled: a source-text key cannot tell a changed credential
 * configuration from an unchanged one, so no custom key binds, its own included. A legacy key (inferred from a stored
 * mode), NULL or any other value never binds; there is no fallback.
 */
export function identityPinMatches(identity: Pick<RegisteredIdentity, "provider" | "providerKind">, pin: unknown): boolean {
    if (identity.providerKind === "custom" || typeof pin !== "string") return false;
    return pin === identityProviderBindingKey(identity);
}

/**
 * Policy fields that are display text, not configuration: kept out of the fingerprint, so a wording change does not
 * strand queued work (Developer default pending Architect, Q1). Every surface still reads the live text.
 */
const POLICY_DISPLAY_FIELDS: ReadonlySet<string> = new Set(["sharingDisabledReason"]);

/** The policy's non-function data, in a stable order; a value JSON cannot express refuses (startup error). */
function policyData(policy: Readonly<IdentityPolicy>): unknown {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(policy).sort()) {
        const value = policy[key];
        if (typeof value === "function" || POLICY_DISPLAY_FIELDS.has(key)) continue;
        let text: string | undefined;
        try { text = JSON.stringify(value); } catch { text = undefined; }
        if (text === undefined) throw invalid(`identity policy field ${key} cannot be part of the sealed configuration.`);
        out[key] = JSON.parse(text);
    }
    return out;
}

/**
 * The fingerprint's interaction entry of the implicit { default }. It is the entry the implicit registry has always had,
 * so a deployment that registers nothing keeps its fingerprint (and its queued items) across this change.
 */
const IMPLICIT_INTERACTION_FINGERPRINT = "transitional";

function fingerprintOf(identities: readonly RegisteredIdentity[], interaction: InteractionDeclaration | "implicit", interactionSetting: string | null): string {
    const config = {
        identities: identities.map((identity) => ({
            id: identity.id,
            label: identity.label,
            default: identity.default,
            provider: identity.providerKind === "custom" ? ["custom", identity.provider.id, fnSource(identity.provider.getToken)] : [identity.providerKind],
            ownerBound: identity.ownerBound,
            sharing: identity.sharing,
            canBind: fnSource(identity.policy.canBind),
            bindPrerequisite: fnSource(identity.policy.bindPrerequisite),
            // The deployment's own policy data (and its version, when it names one) is part of the configuration.
            data: policyData(identity.policy),
        })),
        interaction: interaction === "implicit"
            ? [IMPLICIT_INTERACTION_FINGERPRINT, interactionSetting]
            : interaction.kind === "rule"
                ? ["rule", fnSource(interaction.rule), [...interaction.codes].sort(), interaction.version,
                    // Only present when configured, so a deployment without it keeps its fingerprint.
                    ...(interaction.canMessage ? [["canMessage", fnSource(interaction.canMessage)]] : [])]
                : ["none"],
    };
    return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

export interface SealIdentityRegistryOptions {
    /** @deprecated Unused: no built-in identity reads the environment. Kept so existing callers still compile. */
    env?: Record<string, string | undefined>;
}

function bindCheckFailed(): IdentitySessionError {
    return identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE);
}

function buildSealed(state: PendingState): SealedIdentityRegistry {
    const implicit = state.identities.length === 0;
    let registrations = state.identities;
    let interaction: InteractionDeclaration | "implicit";
    if (state.defaultLabel !== null && !implicit) throw implicitOnlyLabel();
    if (implicit) {
        if (state.interaction) throw invalid("an interaction rule was declared but no identity was registered.");
        // Nothing registered: exactly { default }. PilotSwarm never adds another identity ("user" included).
        registrations = [{ id: IMPLICIT_IDENTITY_ID, label: state.defaultLabel ?? IMPLICIT_IDENTITY_LABEL, provider: AMBIENT_PROVIDER, default: true, policy: { sharing: "allowed" } }];
        interaction = "implicit";
    } else {
        if (!state.interaction) {
            throw invalid("identities are registered but the interaction rule is not named: call registerInteractionPolicy() or declareNoInteractionPolicy().");
        }
        interaction = state.interaction;
    }
    const identities = registrations.map((reg) => freezeIdentity(reg, implicit ? IMPLICIT_IDENTITY_FEATURES : undefined));
    const defaults = identities.filter((identity) => identity.default);
    if (defaults.length !== 1) throw invalid(`exactly one identity must be the default; ${defaults.length} are.`);
    for (const identity of identities) {
        if (identity.ownerBound && identity.policy.sharing === undefined) {
            throw invalid(`identity ${identity.id} is owner-bound and must declare sharing: "private", "read" or "allowed".`);
        }
        if (identity.providerKind === "ambient" && identity.ownerBound) {
            throw invalid(`identity ${identity.id} uses the worker's credentials and cannot be owner-bound.`);
        }
        if (identity.providerKind === "owner-token-broker" && !identity.ownerBound) {
            throw invalid(`identity ${identity.id} uses the owner-token broker and must be owner-bound.`);
        }
        // Only owner-bound trees pass the restricted-session gate today, so a restriction declared on any other identity
        // would not be enforced: refuse it rather than ignore it.
        const declared = identity.policy.features ?? {};
        const restricted = FEATURE_KEYS.filter((key) => key in declared && (declared as Record<string, unknown>)[key] !== PERMISSIVE_FEATURE[key]);
        if (!identity.ownerBound && restricted.length) {
            throw invalid(`identity ${identity.id} is not owner-bound: policy.features cannot restrict ${restricted.join(", ")} for it.`);
        }
    }
    const byId = new Map(identities.map((identity) => [identity.id, identity] as const));
    const defaultIdentity = defaults[0];
    const interactionSetting = interaction === "implicit" ? IMPLICIT_SESSION_INTERACTION : null;
    const fingerprint = fingerprintOf(identities, interaction, interactionSetting);
    const interactionMode: SealedIdentityRegistry["interactionMode"] = interaction === "implicit" ? "none" : interaction.kind;

    const compatibleFor = (sentinel: LegacyIdentitySentinel): RegisteredIdentity[] => identities.filter((identity) => sentinel === LEGACY_DEFAULT_IDENTITY
        ? identity.providerKind === "ambient"
        : identity.providerKind === "owner-token-broker" && identity.ownerBound);

    const legacyCandidate = (sentinel: LegacyIdentitySentinel): RegisteredIdentity | null => {
        const compatible = compatibleFor(sentinel);
        if (compatible.length === 1) return compatible[0];
        if (compatible.includes(defaultIdentity)) return defaultIdentity;
        return null;
    };

    /** canBind for one identity: true/false, or throws the fixed 503 on a throw or a non-boolean. */
    const bindable = (identity: RegisteredIdentity, principal: IdentityBindPrincipal | null, ctx: IdentityBindContext): boolean => {
        const rule = identity.policy.canBind;
        if (!rule) return true;
        let result: unknown;
        try { result = rule(principal, ctx); } catch { throw bindCheckFailed(); }
        if (typeof result !== "boolean") throw bindCheckFailed();
        return result;
    };

    /** Built-in step A prerequisite: a custom-provider identity cannot be bound until credential dispatch exists. */
    const prerequisite = (identity: RegisteredIdentity, principal: IdentityBindPrincipal | null, ctx: IdentityBindContext): boolean => {
        if (identity.providerKind === "custom") return false;
        const check = identity.policy.bindPrerequisite;
        if (!check) return true;
        let result: unknown;
        try { result = check(principal, ctx); } catch { throw bindCheckFailed(); }
        if (!result || typeof result !== "object" || Array.isArray(result)) throw bindCheckFailed();
        const r = result as Record<string, unknown>;
        if (r.ok === true && Object.keys(r).length === 1) return true;
        if (r.ok === false && r.code === BIND_SETUP_REQUIRED && Object.keys(r).length === 2) return false;
        throw bindCheckFailed();
    };

    /** A restricted calling client never reaches an owner-bound identity (decided before any bind rule runs). */
    const withheld = (identity: RegisteredIdentity, ctx: IdentityBindContext): boolean => ctx?.restrictedClient === true
        && (identity.ownerBound || identity.providerKind === "owner-token-broker");

    const ordered = (): RegisteredIdentity[] => [...identities].sort((a, b) => {
        if (a.default !== b.default) return a.default ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const registry: SealedIdentityRegistry = {
        fingerprint,
        implicit,
        interactionMode,
        ids: () => identities.map((identity) => identity.id),
        get: (id) => (typeof id === "string" ? byId.get(id) ?? null : null),
        defaultIdentity: () => defaultIdentity,
        legacyCandidate,
        bindingOf(name, providerPin) {
            if (typeof name !== "string" || !IDENTITY_ID_PATTERN.test(name)) return null;
            const identity = byId.get(name);
            if (!identity || !identityPinMatches(identity, providerPin)) return null;
            return Object.freeze({ id: identity.id, label: identity.label, providerKey: identityProviderBindingKey(identity) });
        },
        projectedMode: (id) => (byId.get(id)?.providerKind === "owner-token-broker" ? "user" : DEFAULT_IDENTITY_MODE),

        listBindable(principal, ctx) {
            try {
                // Filter the whole candidate set first; prerequisites run only on what the caller may see.
                const visible = ordered().filter((identity) => !withheld(identity, ctx) && bindable(identity, principal, ctx));
                const rows = visible.map((identity) => {
                    const shown = { id: identity.id, label: identity.label, default: identity.default,
                        ...(identity.description !== undefined ? { description: identity.description } : {}),
                        ...(identity.notice !== undefined ? { notice: identity.notice } : {}),
                        // A tool sandbox never runs as the owner (ownerBoundSandboxRefusal): a picker then offers only the Worker.
                        ...(identity.ownerBound ? { sandbox: false as const } : {}) };
                    return prerequisite(identity, principal, ctx)
                        ? shown
                        : { ...shown, available: false as const, unavailableReason: BIND_SETUP_REQUIRED, fix: BIND_SETUP_FIX };
                });
                return { identities: rows };
            } catch {
                throw bindCheckFailed();
            }
        },

        resolveCreate(selection, principal, ctx, resolveOpts) {
            const has = (key: keyof IdentitySelection) => selection != null && Object.hasOwn(selection, key) && selection[key] !== undefined;
            // Syntax first: the only check that may run before visibility is decided.
            if (has("identityId") && (typeof selection.identityId !== "string" || !IDENTITY_ID_PATTERN.test(selection.identityId))) {
                throw identityBindError(IDENTITY_SELECTOR_INVALID);
            }
            if (has("identityMode") && selection.identityMode !== DEFAULT_IDENTITY_MODE && selection.identityMode !== "user") {
                throw identityBindError(IDENTITY_SELECTOR_INVALID);
            }
            const candidates: Array<RegisteredIdentity | null> = [];
            if (has("identityId")) candidates.push(byId.get(selection.identityId as string) ?? null);
            if (has("identityMode")) {
                const sentinel = selection.identityMode === "user" ? LEGACY_USER_IDENTITY : LEGACY_DEFAULT_IDENTITY;
                const pinned = resolveOpts?.legacyPins?.[sentinel];
                candidates.push(pinned !== undefined ? (pinned ? byId.get(pinned) ?? null : null) : legacyCandidate(sentinel));
            }
            if (candidates.length === 0) candidates.push(defaultIdentity);
            const check = resolveOpts?.bindCheck !== false;
            try {
                // Every candidate must be disclosable before anything else is said about it.
                for (const candidate of candidates) {
                    if (!candidate || withheld(candidate, ctx) || (check && !bindable(candidate, principal, ctx))) {
                        throw identityBindError(IDENTITY_NOT_BINDABLE);
                    }
                }
            } catch (error) {
                if (isIdentityBindError(error)) throw error;
                throw bindCheckFailed();
            }
            const chosen = candidates[0] as RegisteredIdentity;
            if (candidates.some((candidate) => candidate !== chosen)) throw identityBindError(IDENTITY_SELECTOR_CONFLICT);
            if (check && !prerequisite(chosen, principal, ctx)) throw identityBindError(IDENTITY_UNAVAILABLE);
            return chosen;
        },

        interaction(caller, target, kind) {
            const refuse = (code: string): InteractionDecision => ({ allow: false, code, fixed: code });
            if (!(INTERACTION_KINDS as readonly string[]).includes(kind)) return refuse(IDENTITY_INTERACTION_UNAVAILABLE);
            // F2: an unknown or unregistered identity on either side refuses.
            const callerIdentity = caller?.identity ? byId.get(caller.identity) : undefined;
            const targetIdentity = target?.identity ? byId.get(target.identity) : undefined;
            if (!callerIdentity || !targetIdentity) return refuse(IDENTITY_PARTY_UNKNOWN);
            const callerParty: InteractionRuleParty = Object.freeze({
                identity: callerIdentity.id, rootSessionId: caller.rootSessionId ?? null,
                principal: caller.principal ? Object.freeze({ provider: caller.principal.provider, subject: caller.principal.subject }) : null,
                ownerBound: callerIdentity.ownerBound,
            });
            const targetParty: InteractionRuleParty = Object.freeze({
                identity: targetIdentity.id, rootSessionId: target.rootSessionId ?? null,
                principal: target.principal ? Object.freeze({ provider: target.principal.provider, subject: target.principal.subject }) : null,
                ownerBound: targetIdentity.ownerBound,
            });
            // F3: only the owner drives an owner-bound tree; no pair-rule allow overrides this.
            if (targetIdentity.ownerBound && DRIVING_KINDS.has(kind)) {
                // The actor is the caller's own owner binding: a session with none (a non-owner-bound session, which anyone
                // with access may drive) is never the owner.
                const owner = targetParty.principal;
                const actor = callerParty.principal;
                if (!owner || !actor || !signedIn(owner) || owner.provider !== actor.provider || owner.subject !== actor.subject) {
                    return refuse(IDENTITY_OWNER_BOUND);
                }
            }
            // F4: a message between different session trees (a missing root is another tree) needs the deployment's
            // cross-tree rule; without one only default -> default crosses. Same-tree traffic goes on to the pair rule.
            if (MESSAGE_KINDS.has(kind) && (!callerParty.rootSessionId || callerParty.rootSessionId !== targetParty.rootSessionId)) {
                const canMessage = interaction !== "implicit" && interaction.kind === "rule" ? interaction.canMessage : undefined;
                let crosses: unknown;
                if (canMessage) {
                    try {
                        crosses = canMessage(Object.freeze({ senderIdentityId: callerIdentity.id, targetIdentityId: targetIdentity.id }));
                    } catch {
                        return refuse(IDENTITY_INTERACTION_UNAVAILABLE);
                    }
                    if (typeof crosses !== "boolean") return refuse(IDENTITY_INTERACTION_UNAVAILABLE);
                } else {
                    crosses = callerIdentity.id === defaultIdentity.id && targetIdentity.id === defaultIdentity.id;
                }
                if (!crosses) return refuse(IDENTITY_CROSS_TREE_REFUSED);
            }
            if (interaction === "implicit" || interaction.kind === "none") return { allow: true };
            let result: unknown;
            try { result = interaction.rule(callerParty, targetParty, kind); } catch { return refuse(IDENTITY_INTERACTION_UNAVAILABLE); }
            if (result === "allow") return { allow: true };
            if (result && typeof result === "object" && !Array.isArray(result) && Object.keys(result).length === 1
                && typeof (result as { refuse?: unknown }).refuse === "string" && interaction.codes.has((result as { refuse: string }).refuse)) {
                const code = (result as { refuse: string }).refuse;
                return { allow: false, code, fixed: IDENTITY_INTERACTION_REFUSED };
            }
            return refuse(IDENTITY_INTERACTION_UNAVAILABLE);
        },
    };
    return Object.freeze(registry);
}

/**
 * Seal this process's registry. The worker, portal and MCP server call it at startup before plugins, MCP servers or
 * requests load; it is idempotent once sealed. An invalid or inconsistent registration throws, so the process does not
 * serve; it never falls back to the implicit identity.
 */
export function sealIdentityRegistry(opts: SealIdentityRegistryOptions = {}): SealedIdentityRegistry {
    if (sealed) return sealed;
    // The retired PILOTSWARM_USER_SESSION_* settings stop every reader (worker, portal, MCP server, SDK client) here.
    assertNoUserSessionSettings(process.env);
    if (registrationFailure) throw invalid(`a registration failed before startup sealed the registry: ${registrationFailure}`);
    const state = pending;
    // Tool identity declarations are checked after the seal (validateToolIdentityDeclarations), against what the
    // process actually defines.
    void opts;
    sealed = latched(() => buildSealed(state));
    pending = emptyPending();
    return sealed;
}

/**
 * The identity a system (platform-started) root binds to: the default when it runs on the worker's own credentials,
 * else the single ambient identity the legacy default rows map to; null when there is none (the row keeps a sentinel).
 */
export function systemSessionIdentityId(): string | null {
    const registry = identityRegistry();
    const fallback = registry.defaultIdentity();
    const ambient = fallback.providerKind === "ambient" ? fallback : registry.legacyCandidate(LEGACY_DEFAULT_IDENTITY);
    return ambient?.id ?? null;
}

/** The exact name and verified provider pin a create boundary passes to storage for a root. */
export interface RootIdentityBinding {
    readonly identityId: string;
    readonly identityPin: string;
}

/**
 * The binding a create boundary passes to storage for a root it resolved to `identityId`: the name and the pin of the
 * identity's provider as the sealed registry has it now. Null for an unregistered name. A custom provider's key is
 * returned as is; storage refuses it (custom binding is disabled).
 */
export function rootIdentityBinding(identityId: string): RootIdentityBinding | null {
    const identity = identityRegistry().get(identityId);
    return identity ? Object.freeze({ identityId: identity.id, identityPin: identityProviderBindingKey(identity) }) : null;
}

/**
 * A system (platform-started) root resolves its binding deliberately, never by an implicit default: the ambient
 * identity systemSessionIdentityId names, with its built-in pin. Null when there is none (the create is refused).
 */
export function systemRootBinding(): RootIdentityBinding | null {
    const id = systemSessionIdentityId();
    const binding = id ? rootIdentityBinding(id) : null;
    return binding && identityRegistry().bindingOf(binding.identityId, binding.identityPin) ? binding : null;
}

/** This process's sealed registry; the first read seals it (an SDK client without a worker or portal). */
export function identityRegistry(): SealedIdentityRegistry {
    return sealed ?? sealIdentityRegistry();
}

/** This process's sealed registry as consumers read it: no session mode. The first read seals it. */
export function identityLookup(): IdentityLookup {
    const registry = identityRegistry();
    return Object.freeze({
        fingerprint: registry.fingerprint,
        implicit: registry.implicit,
        interactionMode: registry.interactionMode,
        ids: registry.ids,
        get: registry.get,
        defaultIdentity: registry.defaultIdentity,
        bindingOf: registry.bindingOf,
        listBindable: registry.listBindable,
        resolveCreate: registry.resolveCreate,
        interaction: registry.interaction,
    });
}

/** The binding of a stored name under its provider pin in this process's sealed registry (SealedIdentityRegistry.bindingOf). */
export function identityBindingOf(name: unknown, providerPin: unknown): IdentityBinding | null {
    return identityRegistry().bindingOf(name, providerPin);
}

/** True once this process's registry is sealed. */
export function identityRegistrySealed(): boolean {
    return sealed !== null;
}

/**
 * True when this process's sealed registry lists an owner-bound identity on the owner-token broker: Owner-bound sessions
 * exist only then. The registry decides; no setting does. The first read seals the registry.
 */
export function runAsMeRegistered(registry: SealedIdentityRegistry = identityRegistry()): boolean {
    return registry.ids().some((id) => registry.get(id)?.providerKind === "owner-token-broker");
}

/**
 * @internal Startup only (worker, portal, telemetry, redaction): whether this process's registry lists an owner-bound identity, read
 * without sealing it. Sealed: the sealed answer. Not yet sealed: whether a pending registration adds an owner-token-broker
 * identity (registerIdentity()). It decides nothing the sealed registry does not decide again.
 */
export function runAsMeConfigured(): boolean {
    if (sealed) return runAsMeRegistered(sealed);
    return pending.identities.some((reg) => identityProviderKind(reg.provider) === "owner-token-broker");
}

/**
 * Null when identity sessions may be created/started; otherwise the refusal, always containing "identity sessions are
 * disabled": the sealed registry lists no owner-bound identity, or the platform cannot keep its tokens apart.
 */
export function identitySessionsDisabledReason(
    env: Record<string, string | undefined> = process.env,
    opts?: { useManagedIdentity?: boolean; storage?: IdentityPlatformStorage | null; catalog?: unknown },
): string | null {
    if (!runAsMeRegistered()) return "identity sessions are disabled (no owner-bound identity is registered)";
    const refusal = identityPlatformRefusal(env, opts);
    return refusal ? `identity sessions are disabled: ${refusal}` : null;
}

/**
 * True when creating identity sessions is enabled: the sealed registry lists an owner-bound identity AND the platform (per
 * `env`) allows identity mode (no managed-identity database auth).
 */
export function identitySessionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
    return runAsMeRegistered() && identityPlatformRefusal(env) === null;
}

/**
 * A queued operation carries the fingerprint of the process that admitted it; a delivering process with a different
 * configuration refuses the item (it may be retried after rollout, never revived as allowed).
 */
export function assertIdentityFingerprint(admitted: unknown): void {
    if (typeof admitted !== "string" || admitted !== identityRegistry().fingerprint) {
        throw new IdentitySessionError(`${IDENTITY_REGISTRY_MISMATCH}: this item was admitted under another identity configuration and was not delivered.`, IDENTITY_REGISTRY_MISMATCH, 409);
    }
}

// ── Tool identity declarations ─────────────────────────────────────

/**
 * Which identities see one tool binding and which identity it runs as. Trusted code declares it (declareToolIdentity);
 * agent definitions, packages, MCP advertisements and tool arguments cannot.
 *
 * - runAs: "inherit" (the caller's own identity) or a registered identity id (exact). The ids "inherit" and "none" are
 *   reserved; "none" and "exact:..." are not accepted.
 * - visibleTo: the registered identity ids that see and may call the binding. Absent: every configured identity,
 *   expanded explicitly when the declarations are validated. [] is a deliberate deny-all, the default identity included;
 *   it is never read as omission.
 *
 * A listed caller X runs as X (inherit) or as the declared identity, even when that identity is not listed itself. There
 * are no pairs and no other grant. Dispatch enforces this before every handler (tool-identity-check.ts).
 */
export interface ToolIdentityDeclaration {
    readonly runAs: string;
    readonly visibleTo?: readonly string[];
}

/** The executor of a binding: the caller's own identity, or one registered identity. */
export type ToolRunAs = { readonly kind: "inherit" } | { readonly kind: "exact"; readonly id: string };

/**
 * builtin: PilotSwarm and Copilot CLI built-ins; tool: deployment (statically registered) tools; package: one agent
 * package's tool, "package:<packageId>/<name>"; mcp: one MCP method of one server.
 */
export type ToolBindingOrigin = "builtin" | "tool" | "package" | "mcp";

/** The effective, normalized declaration of one canonical binding. */
export interface EffectiveToolIdentityDeclaration {
    /**
     * The canonical binding key: "builtin:<name>", "tool:<name>", "package:<packageId>/<name>" or
     * "mcp:<canonical server>/<exact tool name>".
     */
    readonly binding: string;
    readonly origin: ToolBindingOrigin;
    readonly name: string;
    /** The identities that see and may call the binding, expanded: an omitted list is every configured identity. */
    readonly visibleTo: readonly string[];
    readonly runAs: ToolRunAs;
    /**
     * declared: a trusted declaration. builtin: the fixed default of a built-in. override: a built-in whose list
     * toolScopeOverrides replaces. omitted: a compatibility row the dispatch layer still synthesizes for an undeclared
     * call (retired in the next step).
     */
    readonly source: "declared" | "builtin" | "override" | "omitted";
}

/**
 * Sparse replacement of built-in visibleTo lists, keyed by built-in name. A present key must be an array of registered
 * identity ids and replaces the whole list ([] admits nobody, the default identity included); an absent key keeps
 * every configured identity. A built-in always runs as the default identity: an override cannot change the executor.
 */
export type ToolScopeOverrides = Readonly<Partial<Record<string, readonly string[]>>>;

/** What startup validation checks the declarations against: the bindings this process actually defines. */
export interface ToolIdentityInventory {
    /** Built-in names (PilotSwarm and Copilot CLI built-ins), without the "builtin:" prefix. */
    readonly builtins: readonly string[];
    /** The registered deployment tool names, without the "tool:" prefix. */
    readonly tools: readonly string[];
    /** The loaded agent package tools: package id → its tool names. A "package:" row binds only to these. */
    readonly packageTools?: Readonly<Record<string, readonly string[]>> | null;
    /** Retired: MCP methods are validated against the loaded catalog by validateMcpToolIdentities. Ignored when present. */
    readonly mcpServers?: readonly string[];
    readonly toolScopeOverrides?: ToolScopeOverrides | null;
}

const BINDING_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** Identity ids no registration may use: "inherit" is the runAs selector, "none" the retired one. */
const RESERVED_IDENTITY_IDS: ReadonlySet<string> = new Set(["inherit", "none"]);
const DECLARATION_FIELDS = new Set(["runAs", "visibleTo"]);
/** Fields of the retired identityScope metadata: a declaration carrying one mixes the old and new shapes. */
const OLD_SCOPE_FIELDS = ["identityScope", "scope", "identityScopes"];
const MIGRATION_HINT = "declare { runAs, visibleTo? } instead of the retired identityScope "
    + "(\"none\" | \"inherit\" | a list): runAs \"inherit\" or an identity id, and the visible identity ids (omitted: all)";

interface StoredToolIdentityRow {
    readonly runAs: ToolRunAs;
    /** null: omitted, every configured identity (expanded when read from the sealed registry). */
    readonly visibleTo: readonly string[] | null;
}

/** Trusted declarations of deployment tools and MCP servers, by canonical binding. */
const toolIdentityRows = new Map<string, StoredToolIdentityRow>();
/** Built-in names PilotSwarm code declared (builtinToolIdentity). */
const builtinToolNames = new Set<string>();
/**
 * The inventory and overrides of the last successful validation; null before one (no worker validated yet). A
 * "tool:" or "package:" row binds only to an (origin, exact name) this inventory lists. A tool registered later, or one
 * of another origin with the same name, is not bound by it.
 */
let validatedToolIdentities: {
    builtins: ReadonlySet<string>;
    tools: ReadonlySet<string>;
    packageTools: ReadonlyMap<string, ReadonlySet<string>>;
    mcpServers: ReadonlySet<string>;
    overrides: ReadonlyMap<string, readonly string[]>;
} | null = null;

/** True when the last validated inventory lists this deployment or package tool binding (true before any validation). */
function inventoryBinds(origin: ToolBindingOrigin, name: string): boolean {
    const inventory = validatedToolIdentities;
    if (!inventory) return true;
    if (origin === "tool") return inventory.tools.has(name);
    if (origin === "package") {
        const slash = name.indexOf("/");
        return inventory.packageTools.get(name.slice(0, slash))?.has(name.slice(slash + 1)) === true;
    }
    return true;
}

const PACKAGE_ID_PATTERN = /^[A-Za-z0-9@][A-Za-z0-9_.@-]{0,127}$/;

function parseBindingName(origin: string, name: string, where: string): string {
    if (!BINDING_NAME_PATTERN.test(name)) throw invalid(`${where}: the name must be 1-128 characters of [A-Za-z0-9_.-].`);
    return name;
}

function parseBinding(binding: unknown): { origin: ToolBindingOrigin; name: string } {
    const text = typeof binding === "string" ? binding : "";
    const at = text.indexOf(":");
    const origin = at > 0 ? text.slice(0, at) : "";
    if (origin === "mcp") {
        throw invalid(`binding ${JSON.stringify(binding)}: an MCP server has no server-level row; declare one row per method with declareMcpToolIdentities({ <server>: { tools: { <exact tool name>: { runAs, visibleTo? } } } }).`);
    }
    if (origin === "package") {
        const rest = text.slice(at + 1);
        const slash = rest.indexOf("/");
        if (slash <= 0 || !PACKAGE_ID_PATTERN.test(rest.slice(0, slash))) {
            throw invalid(`binding ${JSON.stringify(binding)}: a package tool is "package:<packageId>/<name>".`);
        }
        parseBindingName(origin, rest.slice(slash + 1), `binding ${text}`);
        return { origin, name: rest };
    }
    if (origin !== "builtin" && origin !== "tool") {
        throw invalid(`binding ${JSON.stringify(binding)} must be "builtin:<name>", "tool:<name>" or "package:<packageId>/<name>" (MCP methods: declareMcpToolIdentities).`);
    }
    return { origin, name: parseBindingName(origin, text.slice(at + 1), `binding ${text}`) };
}

function parseRunAs(value: unknown, where: string): ToolRunAs {
    if (typeof value !== "string") throw invalid(`${where}: runAs is missing or not a string ("inherit" or an identity id).`);
    if (value === "inherit") return Object.freeze({ kind: "inherit" });
    if (RESERVED_IDENTITY_IDS.has(value) || !IDENTITY_ID_PATTERN.test(value)) {
        throw invalid(`${where}: runAs ${JSON.stringify(value)} is not "inherit" or an identity id (there is no credential-free "none" and no "exact:" form).`);
    }
    return Object.freeze({ kind: "exact", id: value });
}

function parseIdList(value: unknown, where: string, field: string): readonly string[] {
    if (!Array.isArray(value)) throw invalid(`${where}: ${field} must be an array of identity ids ([] admits nobody; omit it for every identity).`);
    const seen = new Set<string>();
    for (const id of value) {
        if (typeof id !== "string" || !IDENTITY_ID_PATTERN.test(id)) throw invalid(`${where}: ${field} entry ${JSON.stringify(id)} is not an identity id.`);
        if (seen.has(id)) throw invalid(`${where}: ${field} names ${id} twice (duplicate).`);
        seen.add(id);
    }
    return Object.freeze([...seen]);
}

function normalizeDeclaration(declaration: unknown, where: string): StoredToolIdentityRow {
    if (typeof declaration === "string" || Array.isArray(declaration) || declaration === null || typeof declaration !== "object") {
        throw invalid(`${where}: ${MIGRATION_HINT}.`);
    }
    const record = declaration as Record<string, unknown>;
    const old = OLD_SCOPE_FIELDS.filter((field) => Object.hasOwn(record, field));
    if (old.length) throw invalid(`${where}: mixes the retired ${old.join(", ")} with the typed declaration; ${MIGRATION_HINT}.`);
    if (Object.hasOwn(record, "callableFrom")) {
        throw invalid(`${where}: callableFrom was renamed visibleTo (the same identity ids; [] still admits nobody); declare { runAs, visibleTo? }.`);
    }
    const extra = Object.keys(record).filter((key) => !DECLARATION_FIELDS.has(key));
    if (extra.length) throw invalid(`${where}: unknown field ${extra.join(", ")} (allowed: runAs, visibleTo).`);
    const runAs = parseRunAs(record.runAs, where);
    const visibleTo = Object.hasOwn(record, "visibleTo") ? parseIdList(record.visibleTo, where, "visibleTo") : null;
    return Object.freeze({ runAs, visibleTo });
}

/** Every identity a row names (visibleTo, exact target) that the registry does not list. */
function unregisteredIds(row: StoredToolIdentityRow, registry: SealedIdentityRegistry): string[] {
    const ids = [...(row.visibleTo ?? []), ...(row.runAs.kind === "exact" ? [row.runAs.id] : [])];
    return [...new Set(ids.filter((id) => !registry.get(id)))];
}

function sameRow(a: StoredToolIdentityRow, b: StoredToolIdentityRow): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Declare which identities see a deployment tool ("tool:<name>") and which identity it runs as (MCP methods:
 * declareMcpToolIdentities). Trusted startup code only. A binding declared twice with a different declaration, a malformed row, the retired
 * identityScope shape or a built-in binding throws IDENTITY_REGISTRY_INVALID; once the registry is sealed, an
 * unregistered id throws at once as well. validateToolIdentityDeclarations() checks every row at startup.
 */
export function declareToolIdentity(binding: string, declaration: ToolIdentityDeclaration): void {
    const { origin } = parseBinding(binding);
    if (origin === "builtin") {
        throw invalid(`${binding}: built-ins are declared by PilotSwarm and always run as the default identity; replace their visibleTo with the worker's toolScopeOverrides.`);
    }
    const row = normalizeDeclaration(declaration, binding);
    if (sealed) {
        const unknown = unregisteredIds(row, sealed);
        if (unknown.length) throw invalid(`${binding} names unregistered identities: ${unknown.join(", ")}.`);
    }
    const existing = toolIdentityRows.get(binding);
    if (existing && !sameRow(existing, row)) throw invalid(`${binding} is declared twice with different declarations.`);
    toolIdentityRows.set(binding, row);
}

/**
 * @internal PilotSwarm's own tool modules: mark a built-in. A built-in always runs as the default identity and is
 * visible to every configured identity unless toolScopeOverrides replaces its list. Returns its binding key.
 */
export function builtinToolIdentity(name: string): string {
    const binding = `builtin:${parseBindingName("builtin", String(name ?? ""), `built-in ${JSON.stringify(name)}`)}`;
    builtinToolNames.add(name);
    return binding;
}

/**
 * The origin mark of a tool object PilotSwarm defined. Module-private: deployment and package code cannot set it, and
 * it survives the `{ ...tool, handler }` wrapping the session layers apply, so dispatch binds a call by the tool's actual
 * origin rather than its name.
 */
const BUILTIN_TOOL_ORIGIN = Symbol("pilotswarm.builtinToolOrigin");

/**
 * @internal Mark every tool a PilotSwarm module defines as a fixed-default built-in; returns the same tool objects,
 * each carrying the built-in origin mark (isBuiltinToolDefinition).
 */
export function declareBuiltinToolIdentities<T extends { name: string } | readonly { name: string }[]>(tools: T): T {
    const list = (Array.isArray(tools) ? tools : [tools]) as readonly { name: string }[];
    for (const tool of list) {
        const name = String(tool?.name ?? "");
        if (!name) continue;
        builtinToolIdentity(name);
        if (tool && typeof tool === "object" && !Object.isFrozen(tool)) {
            Object.defineProperty(tool, BUILTIN_TOOL_ORIGIN, { value: true, enumerable: true, configurable: false, writable: false });
        }
    }
    return tools;
}

/** The origin mark of an agent package's tool: its package id. Module-private, like the built-in mark. */
const PACKAGE_TOOL_ORIGIN = Symbol("pilotswarm.packageToolOrigin");

/**
 * @internal The worker, when it loads an agent package's tools: a copy of the tool carrying the package origin mark, so
 * its binding is "package:<packageId>/<name>" and it never takes a deployment "tool:<name>" row by its name.
 */
export function markPackageTool<T extends object>(tool: T, packageId: string): T {
    if (!PACKAGE_ID_PATTERN.test(String(packageId ?? ""))) throw invalid(`package tool origin ${JSON.stringify(packageId)} is not a package id.`);
    // A refresh re-imports a package's cached module: an unchanged export is the same object, and keeps its marked copy
    // (its identity across reloads), as long as none of its own fields changed.
    const byPackage = markedPackageTools.get(tool);
    const cached = byPackage?.get(packageId);
    if (cached && sameOwnFields(tool, cached)) return cached as T;
    const copy = { ...tool } as T;
    Object.defineProperty(copy, PACKAGE_TOOL_ORIGIN, { value: packageId, enumerable: true, configurable: false, writable: false });
    if (byPackage) byPackage.set(packageId, copy);
    else markedPackageTools.set(tool, new Map([[packageId, copy]]));
    return copy;
}

const markedPackageTools = new WeakMap<object, Map<string, object>>();

function sameOwnFields(source: object, copy: object): boolean {
    const keys = Reflect.ownKeys(source).filter((key) => key !== PACKAGE_TOOL_ORIGIN);
    const copied = Reflect.ownKeys(copy).filter((key) => key !== PACKAGE_TOOL_ORIGIN);
    return keys.length === copied.length
        && keys.every((key) => Object.hasOwn(copy, key) && (source as Record<PropertyKey, unknown>)[key] === (copy as Record<PropertyKey, unknown>)[key]);
}

/** @internal The package id of a tool markPackageTool marked, else null. */
export function packageToolOrigin(tool: unknown): string | null {
    const value = tool && typeof tool === "object" ? (tool as Record<symbol, unknown>)[PACKAGE_TOOL_ORIGIN] : undefined;
    return typeof value === "string" ? value : null;
}

/** @internal True when a tool object was defined by PilotSwarm (declareBuiltinToolIdentities): its binding is "builtin:<name>". */
export function isBuiltinToolDefinition(tool: unknown): boolean {
    return Boolean(tool && typeof tool === "object" && (tool as Record<symbol, unknown>)[BUILTIN_TOOL_ORIGIN] === true);
}

/** What one validation saw: the names the frozen legacy tool sets are compiled over (3a-2, O3). */
export interface ValidatedToolInventory {
    readonly builtins: readonly string[];
    readonly tools: readonly string[];
    readonly packageTools: Readonly<Record<string, readonly string[]>>;
}
/**
 * The frozen tool set of one legacy-restricted identity (O3): `allowed` holds every validated name today's route ran for
 * it; `denied` the names today's route refused as policy denials (IDENTITY_DENIED_TOOLS). Any other name (a stamp name,
 * or a name unknown at validation) is refused with today's stamp refusal. Exact names only; compiled at validation.
 */
export interface LegacyToolSet {
    readonly allowed: ReadonlySet<string>;
    readonly denied: ReadonlySet<string>;
}
type LegacyToolCompiler = (inventory: ValidatedToolInventory, legacyRestrictedIds: readonly string[]) => ReadonlyMap<string, LegacyToolSet>;
let inventoryValidatedHook: LegacyToolCompiler | null = null;
/** The legacy tool sets of the last validation; null until a validation in this process compiled them. */
let legacyToolSets: ReadonlyMap<string, LegacyToolSet> | null = null;
/** @internal identity-tool-policy compiles the frozen legacy tool sets at each startup validation. */
export function installToolInventoryValidated(hook: LegacyToolCompiler): void {
    inventoryValidatedHook = hook;
}

/**
 * The frozen legacy tool set of an identity: a set for a legacy-restricted identity, null for any other identity, and
 * undefined when no validation in this process compiled the sets (an SDK use without a worker).
 */
export function legacyToolSet(identityId: string | null | undefined): LegacyToolSet | null | undefined {
    if (legacyToolSets === null) return undefined;
    return (typeof identityId === "string" ? legacyToolSets.get(identityId) : undefined) ?? null;
}

function effectiveDeclaration(binding: string, origin: ToolBindingOrigin, name: string, registry: SealedIdentityRegistry): EffectiveToolIdentityDeclaration | null {
    const defaultId = registry.defaultIdentity().id;
    if (origin === "builtin") {
        if (!builtinToolNames.has(name) && !validatedToolIdentities?.builtins.has(name)) return null;
        // A built-in is for every configured identity unless the deployment replaces its whole list by exact name.
        const override = validatedToolIdentities?.overrides.get(name);
        return Object.freeze({
            binding, origin, name, visibleTo: override ?? Object.freeze([...registry.ids()]), runAs: Object.freeze({ kind: "exact", id: defaultId }),
            source: override ? "override" : "builtin",
        });
    }
    const row = toolIdentityRows.get(binding);
    if (!row) return null;
    // Once a worker validated its inventory, a row binds only to an (origin, exact name) that inventory listed.
    if (!inventoryBinds(origin, name)) return null;
    // An omitted visibleTo is every configured identity of the sealed registry, explicitly.
    const visibleTo = row.visibleTo ?? Object.freeze([...registry.ids()]);
    return Object.freeze({ binding, origin, name, visibleTo, runAs: row.runAs, source: "declared" });
}

/**
 * The effective declaration of a canonical binding, or null for a binding without one (a missing declaration is not an
 * omitted visibleTo list, and grants nothing here). The first read seals the registry. A malformed key (a
 * method-qualified MCP key included) throws.
 */
export function toolIdentityDeclaration(binding: string): EffectiveToolIdentityDeclaration | null {
    const { origin, name } = parseBinding(binding);
    return effectiveDeclaration(binding, origin, name, identityRegistry());
}

/**
 * SESSION-TOOL-BIND: the effective "tool:<name>" row of a per-session application tool that the session manager bound to
 * one session (its exact handler, one configuration version). The row is read live, so a changed or removed row applies
 * at once. It is not limited to the worker's registered inventory, which never lists session tools: the session
 * manager's binding is that tool's validation. null without a row.
 */
export function sessionToolIdentityDeclaration(name: string): EffectiveToolIdentityDeclaration | null {
    const binding = `tool:${name}`;
    parseBinding(binding);
    const registry = identityRegistry();
    const row = toolIdentityRows.get(binding);
    if (!row) return null;
    const visibleTo = row.visibleTo ?? Object.freeze([...registry.ids()]);
    return Object.freeze({ binding, origin: "tool" as ToolBindingOrigin, name, visibleTo, runAs: row.runAs, source: "declared" as const });
}

/**
 * The worker's real inventory against the declared rows: `undeclared` lists the registered deployment and package tools
 * that have no row (each is offered to nobody and every call is refused, TOOL_UNDECLARED); `unknownRows` lists the
 * "tool:" rows that name no registered tool (they grant nothing). PilotSwarm built-ins are not listed (they are
 * synthesized). Both are sorted, for the worker's startup and reload log.
 */
export function toolIdentityInventoryReport(registered: Iterable<{ name?: unknown } | null | undefined>): { undeclared: string[]; unknownRows: string[] } {
    const bindings = new Set<string>();
    const undeclared = new Set<string>();
    for (const tool of registered) {
        const name = typeof tool?.name === "string" ? tool.name : "";
        if (!name || isBuiltinToolDefinition(tool)) continue;
        const pkg = packageToolOrigin(tool);
        const binding = pkg ? `package:${pkg}/${name}` : `tool:${name}`;
        bindings.add(binding);
        // A row that the last validated inventory does not bind (a tool registered after it) admits nobody either.
        if (!toolIdentityRows.has(binding) || !inventoryBinds(pkg ? "package" : "tool", pkg ? `${pkg}/${name}` : name)) undeclared.add(pkg ? binding : name);
    }
    const unknownRows = [...toolIdentityRows.keys()].filter((binding) => (binding.startsWith("tool:") || binding.startsWith("package:"))
        && !bindings.has(binding));
    return { undeclared: [...undeclared].sort(), unknownRows: unknownRows.sort() };
}

/** @internal Every declared "tool:" and "package:" row's binding, bound or not (a worker builds its inventory with it). */
export function declaredToolIdentityBindings(): string[] {
    return [...toolIdentityRows.keys()].sort();
}

/** Every effective declaration (declared rows and built-ins), for listings. */
export function declaredToolIdentities(): ReadonlyMap<string, EffectiveToolIdentityDeclaration> {
    const registry = identityRegistry();
    const keys = new Set<string>([
        ...[...builtinToolNames, ...(validatedToolIdentities?.builtins ?? [])].map((name) => `builtin:${name}`),
        ...toolIdentityRows.keys(),
    ]);
    const out = new Map<string, EffectiveToolIdentityDeclaration>();
    for (const binding of [...keys].sort()) {
        const { origin, name } = parseBinding(binding);
        const effective = effectiveDeclaration(binding, origin, name, registry);
        if (effective) out.set(binding, effective);
    }
    return out;
}

function inventoryNames(value: unknown, origin: ToolBindingOrigin, field: string, errors: string[]): Set<string> {
    const names = new Set<string>();
    if (!Array.isArray(value)) {
        errors.push(`${field} must be an array of names.`);
        return names;
    }
    for (const name of value) {
        try {
            parseBindingName(origin, typeof name === "string" ? name : "", `${field} entry ${JSON.stringify(name)}`);
        } catch (error) {
            errors.push(String((error as Error).message).replace(`${IDENTITY_REGISTRY_INVALID}: `, ""));
            continue;
        }
        if (names.has(name)) errors.push(`${field} lists ${origin}:${name} twice (duplicate).`);
        names.add(name);
    }
    return names;
}

/**
 * Startup and reload validation of every tool identity declaration against the sealed registry and the bindings this
 * process defines. Every visibleTo id and exact target must be registered, on [] rows too; a declared binding missing
 * from the inventory, a malformed or duplicate entry, or a bad toolScopeOverrides value (a non-array, an unknown or
 * non-built-in name, an unregistered or repeated id) fails with IDENTITY_REGISTRY_INVALID naming each binding and
 * reason. Nothing is installed on failure: the last valid inventory and overrides stay in force. On success they become
 * this process's effective declarations, and an omitted visibleTo reads as every configured identity. Never acquires a
 * token.
 */
export function validateToolIdentityDeclarations(inventory: ToolIdentityInventory): ReadonlyMap<string, EffectiveToolIdentityDeclaration> {
    if (!sealed) throw invalid("tool identity declarations are validated after sealIdentityRegistry().");
    const registry = sealed;
    const errors: string[] = [];
    const input = (inventory && typeof inventory === "object" ? inventory : {}) as Partial<ToolIdentityInventory>;
    const builtins = inventoryNames(input.builtins, "builtin", "builtins", errors);
    const tools = inventoryNames(input.tools, "tool", "tools", errors);
    const packageTools = new Map<string, ReadonlySet<string>>();
    const rawPackages = input.packageTools;
    if (rawPackages !== undefined && rawPackages !== null) {
        if (typeof rawPackages !== "object" || Array.isArray(rawPackages)) errors.push("packageTools must map package ids to arrays of tool names.");
        else {
            for (const [packageId, names] of Object.entries(rawPackages)) {
                if (!PACKAGE_ID_PATTERN.test(packageId)) { errors.push(`packageTools: ${JSON.stringify(packageId)} is not a package id.`); continue; }
                packageTools.set(packageId, inventoryNames(names, "tool", `packageTools.${packageId}`, errors));
            }
        }
    }
    const mcpServers = new Set<string>();

    for (const name of builtinToolNames) if (!builtins.has(name)) errors.push(`builtin:${name}: unknown built-in (not in the inventory).`);
    // A row binds to its (origin, exact name) while the inventory lists it; a row naming an absent tool is not an error
    // (it grants nothing, and a tool registered under that name later is not bound by it until a validation lists it).
    for (const [binding, row] of toolIdentityRows) {
        const unknown = unregisteredIds(row, registry);
        if (unknown.length) errors.push(`${binding}: names unregistered identities: ${unknown.join(", ")}.`);
    }

    const overrides = new Map<string, readonly string[]>();
    const raw = input.toolScopeOverrides;
    if (raw !== undefined && raw !== null) {
        if (typeof raw !== "object" || Array.isArray(raw)) {
            errors.push("toolScopeOverrides must be an object mapping built-in names to arrays of identity ids.");
        } else {
            for (const key of Object.keys(raw)) {
                const where = `toolScopeOverrides.${key}`;
                if (!builtins.has(key)) {
                    const deployment = key.includes(":") || tools.has(key);
                    errors.push(deployment
                        ? `${where}: not a built-in; deployment tools and MCP servers declare their visibleTo with declareToolIdentity().`
                        : `${where}: unknown built-in.`);
                    continue;
                }
                const value = (raw as Record<string, unknown>)[key];
                if (!Array.isArray(value)) {
                    errors.push(`${where}: must be an array of identity ids ([] admits nobody); a built-in always runs as the default identity and takes no runAs.`);
                    continue;
                }
                let ids: readonly string[];
                try { ids = parseIdList(value, where, "visibleTo"); } catch (error) {
                    errors.push(String((error as Error).message).replace(`${IDENTITY_REGISTRY_INVALID}: `, ""));
                    continue;
                }
                const unknown = ids.filter((id) => !registry.get(id));
                if (unknown.length) { errors.push(`${where}: names unregistered identities: ${unknown.join(", ")}.`); continue; }
                overrides.set(key, ids);
            }
        }
    }
    if (errors.length) throw invalid(`tool identity declarations are invalid: ${errors.join(" ")}`);
    const inventoryKey = (inventory: { tools: ReadonlySet<string>; packageTools: ReadonlyMap<string, ReadonlySet<string>> } | null) => inventory
        ? JSON.stringify([[...inventory.tools].sort(), [...inventory.packageTools].map(([id, names]) => [id, [...names].sort()]).sort()]) : null;
    const previous = inventoryKey(validatedToolIdentities);
    validatedToolIdentities = { builtins, tools, packageTools, mcpServers, overrides };
    // 3a-2 (O3): the frozen legacy tool sets are compiled over exactly this inventory, once per validation.
    const legacyRestrictedIds = [...registry.ids()].filter((id) => registry.get(id)?.legacyRestricted === true);
    legacyToolSets = inventoryValidatedHook ? inventoryValidatedHook(Object.freeze({
        builtins: Object.freeze([...builtins]), tools: Object.freeze([...tools]),
        packageTools: Object.freeze(Object.fromEntries([...packageTools].map(([id, names]) => [id, Object.freeze([...names])]))),
    }), Object.freeze(legacyRestrictedIds)) : new Map();
    // The bound inventory is part of the published policy: a change moves the generation (in-flight dispatches recheck).
    if (previous !== inventoryKey(validatedToolIdentities)) bumpMcpPolicy();
    return declaredToolIdentities();
}


// ── MCP method identity declarations ───────────────────────────────

/** A call names an MCP (server, method) pair that has no row: refused, for every caller, the default identity included. */
export const MCP_TOOL_UNDECLARED = "MCP_TOOL_UNDECLARED";
/** The methods of one STDIO server declare more than one runAs (inherit and an id, or two ids). */
export const MCP_STDIO_RUN_AS_CONFLICT = "MCP_STDIO_RUN_AS_CONFLICT";

/** One MCP server's rows: one per exact wire method name. No server-level row, wildcard, merge or default. */
export interface McpServerToolIdentities {
    readonly tools: Readonly<Record<string, ToolIdentityDeclaration>>;
}

/**
 * The deployment form: mcpServers[canonicalServerId].tools[exactWireName], each the same row as any other tool. A
 * canonical server id is the deployment catalog name of the server, or "pkg:<packageId>/<name>" for an agent package's.
 */
export type McpToolIdentityManifest = Readonly<Record<string, McpServerToolIdentities>>;

/** The transport of a loaded catalog server, for the STDIO common-runAs rule. */
export interface McpToolIdentityCatalogEntry {
    readonly transport: "stdio" | "http";
}

/**
 * One catalog server's transport binding as the worker publishes it: the trusted definition every dispatch of the
 * server uses. HTTP: the upstream URL, the deployment's configured headers (the default identity's credential for it)
 * and the credential target of its other executors. STDIO: the launch definition.
 */
export interface McpTransportBinding extends McpToolIdentityCatalogEntry {
    readonly url?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly credentialTarget?: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly cwd?: string;
}

/** A published binding and its fingerprint (a hash of the whole definition; equal fingerprints, equal binding). */
export interface PublishedMcpBinding {
    readonly binding: McpTransportBinding;
    readonly fingerprint: string;
}

/** A dispatch authorized under one policy generation reached its forward under another: refused, nothing sent. */
export const MCP_DISPATCH_STALE = "MCP_DISPATCH_STALE";

const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MCP_PACKAGE_ID_PATTERN = /^[A-Za-z0-9@][A-Za-z0-9_.@-]{0,127}$/;
const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const MCP_SERVER_FIELDS = new Set(["tools"]);

/** Trusted per-method rows, by canonical server id, then exact wire method name. */
const mcpToolRows = new Map<string, ReadonlyMap<string, StoredToolIdentityRow>>();
/** The published transport bindings, by canonical server id; replaced only as a whole by publishMcpToolPolicy. */
let mcpPublishedBindings: ReadonlyMap<string, PublishedMcpBinding> = new Map();
/**
 * The published server membership (a server's identityContexts), by canonical id: the exact registered ids it serves.
 * null: the last publication carried no membership (an embedder without a worker), so the server level restricts nothing.
 */
let mcpPublishedMembers: ReadonlyMap<string, readonly string[]> | null = null;
/** The packages in service (setMcpPackagesInService); null when the worker never said. */
let mcpPublishedPackages: ReadonlySet<string> | null = null;
/** How often each package left service. */
const mcpPackageDepartures = new Map<string, number>();
/** Moves on every change of the MCP rows or the published bindings; never moves back. */
let mcpPolicyGeneration = 0;
const mcpPolicyListeners = new Set<(generation: number) => void>();

function bumpMcpPolicy(): void {
    mcpPolicyGeneration += 1;
    for (const listener of [...mcpPolicyListeners]) {
        try { listener(mcpPolicyGeneration); } catch { /* a listener never blocks a publication */ }
    }
}

function parseMcpServerId(id: string, where: string): string {
    if (MCP_SERVER_NAME_PATTERN.test(id)) return id;
    const pkg = /^pkg:([^/]+)\/(.+)$/.exec(id);
    if (pkg && MCP_PACKAGE_ID_PATTERN.test(pkg[1]!) && MCP_SERVER_NAME_PATTERN.test(pkg[2]!)) return id;
    throw invalid(`${where}: the MCP server id must be a deployment server name (1-128 characters of [A-Za-z0-9_.-]) or "pkg:<packageId>/<name>".`);
}

/**
 * The canonical id of a server: its own name for a deployment catalog server (packageId null), else
 * "pkg:<packageId>/<name>". A package server therefore never takes a deployment server's rows, whatever its name.
 */
export function mcpCanonicalServerId(name: string, packageId: string | null | undefined): string {
    return typeof packageId === "string" && packageId !== "" ? `pkg:${packageId}/${name}` : name;
}

function normalizeMcpServer(server: string, entry: unknown): ReadonlyMap<string, StoredToolIdentityRow> {
    parseMcpServerId(server, `mcpServers[${JSON.stringify(server)}]`);
    const where = `mcpServers.${server}`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw invalid(`${where}: must be { tools: { <tool>: { runAs, visibleTo? } } }.`);
    const record = entry as Record<string, unknown>;
    const extra = Object.keys(record).filter((key) => !MCP_SERVER_FIELDS.has(key));
    if (extra.length) throw invalid(`${where}: unknown field ${extra.join(", ")} (a server carries only tools; there is no server-level row).`);
    const tools = record.tools;
    if (tools === null || typeof tools !== "object" || Array.isArray(tools)) throw invalid(`${where}: tools must be an object keyed by exact tool name.`);
    const rows = new Map<string, StoredToolIdentityRow>();
    for (const [tool, declaration] of Object.entries(tools as Record<string, unknown>)) {
        if (tool.includes("*")) throw invalid(`${where}.tools: a wildcard tool name is not accepted; name each method.`);
        if (!MCP_TOOL_NAME_PATTERN.test(tool)) throw invalid(`${where}.tools: tool name ${JSON.stringify(tool)} must be 1-128 characters of [A-Za-z0-9_.-].`);
        rows.set(tool, normalizeDeclaration(declaration, `${where}.tools.${tool}`));
    }
    return rows;
}

function sameServerRows(a: ReadonlyMap<string, StoredToolIdentityRow>, b: ReadonlyMap<string, StoredToolIdentityRow>): boolean {
    if (a.size !== b.size) return false;
    for (const [tool, row] of a) { const other = b.get(tool); if (!other || !sameRow(row, other)) return false; }
    return true;
}

/**
 * Declare who sees each method of MCP servers and which identity it runs as, in the deployment form
 * mcpServers[canonicalServerId].tools[exactWireName] = { runAs, visibleTo? }, or one server as (canonicalServerId,
 * { tools }). Trusted startup code only. All or nothing: a malformed or retired row, a wildcard, an unknown field, an
 * unregistered id (once sealed) or a server declared again with other rows throws IDENTITY_REGISTRY_INVALID and installs
 * nothing; an identical repeat is accepted. A method without a row is never offered or callable, by any identity.
 */
export function declareMcpToolIdentities(manifest: McpToolIdentityManifest): void;
export function declareMcpToolIdentities(server: string, declaration: McpServerToolIdentities): void;
export function declareMcpToolIdentities(first: McpToolIdentityManifest | string, second?: McpServerToolIdentities): void {
    const manifest: Record<string, unknown> = typeof first === "string" ? { [first]: second } : first as Record<string, unknown>;
    if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
        throw invalid("mcpServers must be an object keyed by MCP server id.");
    }
    const staged = new Map<string, ReadonlyMap<string, StoredToolIdentityRow>>();
    for (const [server, entry] of Object.entries(manifest)) {
        const rows = normalizeMcpServer(server, entry);
        if (sealed) {
            for (const [tool, row] of rows) {
                const unknown = unregisteredIds(row, sealed);
                if (unknown.length) throw invalid(`mcpServers.${server}.tools.${tool} names unregistered identities: ${unknown.join(", ")}.`);
            }
        }
        const existing = mcpToolRows.get(server);
        if (existing && !sameServerRows(existing, rows)) throw invalid(`mcpServers.${server} is declared twice with different tools or rows (no merge).`);
        staged.set(server, rows);
    }
    let changed = false;
    for (const [server, rows] of staged) {
        if (!mcpToolRows.has(server)) changed = true;
        mcpToolRows.set(server, rows);
    }
    if (changed) bumpMcpPolicy();
}

/**
 * The effective row of one MCP (server, method) pair, by canonical server id and exact wire name, or null when the pair
 * has no row (there is no server row, wildcard or default). An omitted visibleTo reads as every configured identity.
 */
export function mcpToolIdentityDeclaration(server: string, tool: string): EffectiveToolIdentityDeclaration | null {
    if (typeof server !== "string" || typeof tool !== "string") return null;
    const row = mcpToolRows.get(server)?.get(tool);
    if (!row) return null;
    const visibleTo = row.visibleTo ?? Object.freeze([...identityRegistry().ids()]);
    return Object.freeze({ binding: `mcp:${server}/${tool}`, origin: "mcp", name: tool, visibleTo, runAs: row.runAs, source: "declared" });
}

/** The exact method names declared for a canonical server ([] when it declares none). */
export function mcpDeclaredToolNames(server: string): readonly string[] {
    return [...(mcpToolRows.get(server)?.keys() ?? [])].sort();
}

/** Every declared MCP pair's effective row, by canonical server id then method name, for listings. */
export function declaredMcpToolIdentities(): ReadonlyMap<string, ReadonlyMap<string, EffectiveToolIdentityDeclaration>> {
    const out = new Map<string, ReadonlyMap<string, EffectiveToolIdentityDeclaration>>();
    for (const server of [...mcpToolRows.keys()].sort()) {
        const tools = new Map<string, EffectiveToolIdentityDeclaration>();
        for (const tool of [...mcpToolRows.get(server)!.keys()].sort()) tools.set(tool, mcpToolIdentityDeclaration(server, tool)!);
        out.set(server, tools);
    }
    return out;
}

function runAsLabel(runAs: ToolRunAs): string {
    return runAs.kind === "exact" ? runAs.id : runAs.kind;
}

/** A row that exposes its method to someone: not a present [] list. */
function enabledRow(row: StoredToolIdentityRow): boolean {
    return row.visibleTo === null || row.visibleTo.length > 0;
}

function stdioConflict(server: string, rows: ReadonlyMap<string, StoredToolIdentityRow>): string | null {
    // One host per (server, session): every enabled method shares one runAs. A [] row stays validated but is not exposed,
    // so its runAs counts only once a reload enables it. Inherit for several callers is valid (the host runs as the
    // session's identity); so is one exact id for callers other than it.
    const entries = [...rows].filter(([, row]) => enabledRow(row)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (!entries.length) return null;
    const labels = new Set(entries.map(([, row]) => (row.runAs.kind === "exact" ? `exact:${row.runAs.id}` : row.runAs.kind)));
    if (labels.size <= 1) return null;
    return `server ${server}, ${entries.map(([tool, row]) => `${tool}=${runAsLabel(row.runAs)}`).join(", ")}; all methods of a STDIO server must share one runAs`;
}

function stdioConflictError(message: string): IdentitySessionError {
    return new IdentitySessionError(`${MCP_STDIO_RUN_AS_CONFLICT}: ${message}`, MCP_STDIO_RUN_AS_CONFLICT, 500);
}

/**
 * The identity a STDIO server's one host per (server, session) runs as for the session's caller X: the common runAs of
 * the server's enabled rows (X for inherit, else the declared id). null when the server has no enabled method (no host
 * runs), when its enabled rows conflict, or when X is not set.
 */
export function mcpStdioHostExecutor(server: string, callerIdentityId: string | null | undefined): string | null {
    const rows = mcpToolRows.get(server);
    if (!rows || typeof callerIdentityId !== "string" || !callerIdentityId || stdioConflict(server, rows)) return null;
    // A caller the server does not serve has no host: a publication that drops it rebinds and reaps a warm one.
    if (!mcpServerServes(server, callerIdentityId)) return null;
    const first = [...rows.values()].find(enabledRow);
    if (!first) return null;
    return first.runAs.kind === "inherit" ? callerIdentityId : first.runAs.id;
}

/** The STDIO conflict of a declared server's current rows ("MCP_STDIO_RUN_AS_CONFLICT: ..."), or null. */
export function mcpStdioRunAsConflict(server: string): string | null {
    const rows = mcpToolRows.get(server);
    const conflict = rows ? stdioConflict(server, rows) : null;
    return conflict ? `${MCP_STDIO_RUN_AS_CONFLICT}: ${conflict}` : null;
}

/**
 * The STDIO rule for one server's rows, as a pure check for an attach or a reload before anything starts: every enabled
 * row (a [] row is not counted until enabled) declares the server's one runAs. Throws MCP_STDIO_RUN_AS_CONFLICT naming each method's runAs; a
 * malformed row throws IDENTITY_REGISTRY_INVALID.
 */
export function checkMcpStdioRunAs(server: string, tools: Readonly<Record<string, ToolIdentityDeclaration>>): void {
    const conflict = stdioConflict(server, normalizeMcpServer(server, { tools }));
    if (conflict) throw stdioConflictError(conflict);
}

/**
 * Each declared server's failure against the loaded catalog (canonical id → transport), by canonical id; empty when
 * every declaration is valid. A deployment server missing from the catalog or a row naming an unregistered identity is
 * IDENTITY_REGISTRY_INVALID; a STDIO server whose methods do not share one runAs starts with MCP_STDIO_RUN_AS_CONFLICT.
 * A "pkg:" server that is not loaded is skipped (its package may not be installed here).
 */
export function mcpToolIdentityFailures(catalog: Readonly<Record<string, McpToolIdentityCatalogEntry>>,
    candidateRows: ReadonlyMap<string, ReadonlyMap<string, StoredToolIdentityRow>> = mcpToolRows): ReadonlyMap<string, string> {
    if (!sealed) throw invalid("MCP tool identity declarations are validated after sealIdentityRegistry().");
    const registry = sealed;
    const out = new Map<string, string>();
    const known = catalog && typeof catalog === "object" ? catalog : {};
    for (const [server, rows] of candidateRows) {
        const reasons: string[] = [];
        for (const [tool, row] of rows) {
            const unknown = unregisteredIds(row, registry);
            if (unknown.length) reasons.push(`mcpServers.${server}.tools.${tool}: names unregistered identities: ${unknown.join(", ")}.`);
        }
        const entry = Object.hasOwn(known, server) ? known[server] : undefined;
        if (!entry && !server.startsWith("pkg:")) reasons.push(`mcpServers.${server}: unknown MCP server (not in the loaded catalog).`);
        if (reasons.length) { out.set(server, reasons.join(" ")); continue; }
        const conflict = entry?.transport === "stdio" ? stdioConflict(server, rows) : null;
        if (conflict) out.set(server, `${MCP_STDIO_RUN_AS_CONFLICT}: ${conflict}`);
    }
    return out;
}

/**
 * Validate the declared MCP rows against the loaded catalog before it is published: at startup, on a reload, a package
 * merge and an attach. Throws IDENTITY_REGISTRY_INVALID (an unknown deployment server, an unregistered id), else
 * MCP_STDIO_RUN_AS_CONFLICT. A catalog server without rows is valid: none of its methods is offered.
 */
export function validateMcpToolIdentities(catalog: Readonly<Record<string, McpToolIdentityCatalogEntry>>): void {
    throwMcpFailures(mcpToolIdentityFailures(catalog));
}

function throwMcpFailures(failures: ReadonlyMap<string, string>): void {
    const all = [...failures.values()];
    const prefix = `${MCP_STDIO_RUN_AS_CONFLICT}: `;
    const errors = all.filter((reason) => !reason.startsWith(prefix));
    if (errors.length) throw invalid(`MCP tool identity declarations are invalid: ${errors.join(" ")}`);
    const conflicts = all.filter((reason) => reason.startsWith(prefix)).map((reason) => reason.slice(prefix.length));
    if (conflicts.length) throw stdioConflictError(conflicts.join(" | "));
}

function stringRecord(value: unknown, where: string): Record<string, string> | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(`${where} must be an object of strings.`);
    const out: Record<string, string> = {};
    for (const key of Object.keys(value).sort()) {
        const item = (value as Record<string, unknown>)[key];
        if (typeof item !== "string") throw invalid(`${where}.${key} must be a string.`);
        out[key] = item;
    }
    return out;
}

function normalizeMcpBinding(id: string, entry: unknown): McpTransportBinding {
    const where = `MCP catalog ${id}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalid(`${where} must be an object.`);
    const raw = entry as Record<string, unknown>;
    if (raw.transport !== "http" && raw.transport !== "stdio") throw invalid(`${where}: transport must be "http" or "stdio".`);
    const optionalString = (field: string) => {
        if (raw[field] === undefined) return undefined;
        if (typeof raw[field] !== "string" || raw[field] === "") throw invalid(`${where}: ${field} must be a non-empty string.`);
        return raw[field] as string;
    };
    const args = raw.args === undefined ? undefined : Array.isArray(raw.args) && raw.args.every((a) => typeof a === "string")
        ? Object.freeze([...raw.args as string[]]) : (() => { throw invalid(`${where}: args must be an array of strings.`); })();
    const headers = stringRecord(raw.headers, `${where}.headers`);
    const env = stringRecord(raw.env, `${where}.env`);
    const binding: Record<string, unknown> = { transport: raw.transport };
    for (const [field, value] of [["url", optionalString("url")], ["credentialTarget", optionalString("credentialTarget")],
        ["command", optionalString("command")], ["cwd", optionalString("cwd")]] as const) if (value !== undefined) binding[field] = value;
    if (headers) binding.headers = Object.freeze(headers);
    if (args) binding.args = args;
    if (env) binding.env = Object.freeze(env);
    return Object.freeze(binding) as unknown as McpTransportBinding;
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value && typeof value === "object") {
        return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
}

function mcpBindingFingerprint(binding: McpTransportBinding): string {
    return createHash("sha256").update(canonicalJson(binding)).digest("hex");
}

/**
 * The transport binding of one MCP catalog definition as the CLI would be given it (type, url, headers, command, args,
 * env, cwd; non-string values dropped), with the credential target the deployment gave it. "http" and "sse" are HTTP.
 */
export function mcpTransportBindingOf(definition: unknown, credentialTarget?: string | null): McpTransportBinding {
    const cfg = (definition && typeof definition === "object" ? definition : {}) as Record<string, unknown>;
    const strings = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : undefined;
    const remote = cfg.type === "http" || cfg.type === "sse" || (typeof cfg.url === "string" && typeof cfg.command !== "string");
    const raw: Record<string, unknown> = remote
        ? { transport: "http", url: typeof cfg.url === "string" && cfg.url ? cfg.url : undefined, headers: strings(cfg.headers),
            credentialTarget: typeof credentialTarget === "string" && credentialTarget ? credentialTarget : undefined }
        : { transport: "stdio", command: typeof cfg.command === "string" && cfg.command ? cfg.command : undefined,
            args: Array.isArray(cfg.args) ? cfg.args.filter((a) => typeof a === "string") : undefined, env: strings(cfg.env),
            cwd: typeof cfg.cwd === "string" && cfg.cwd ? cfg.cwd : undefined,
            credentialTarget: typeof credentialTarget === "string" && credentialTarget ? credentialTarget : undefined };
    for (const key of Object.keys(raw)) if (raw[key] === undefined) delete raw[key];
    return normalizeMcpBinding("definition", raw);
}

/** The fingerprint publishMcpToolPolicy gives a binding (equal fingerprints, equal binding). */
export function mcpTransportBindingFingerprint(binding: McpTransportBinding): string {
    return mcpBindingFingerprint(normalizeMcpBinding("binding", binding));
}

/** The current MCP policy generation: it moves on every change of the rows or the published bindings. */
export function mcpToolPolicyGeneration(): number {
    return mcpPolicyGeneration;
}

/** The published transport binding of a canonical server id, or null when none is published. */
export function mcpPublishedBinding(server: string): PublishedMcpBinding | null {
    return typeof server === "string" ? mcpPublishedBindings.get(server) ?? null : null;
}

/**
 * The exact registered ids a canonical server serves, as last published; null when the last publication carried no
 * membership. A server missing from a published membership serves the default identity only.
 */
export function mcpServerMembers(server: string): readonly string[] | null {
    if (mcpPublishedMembers === null || typeof server !== "string") return null;
    const listed = mcpPublishedMembers.get(server);
    if (listed) return listed;
    try { return Object.freeze([identityRegistry().defaultIdentity().id]); } catch { return Object.freeze([]); }
}

/**
 * The packages in service on this worker. A package that left ends its open servers at once, whether or not the catalog that
 * comes with it can be published.
 */
export function setMcpPackagesInService(packageIds: Iterable<string>): void {
    const previous = mcpPublishedPackages;
    mcpPublishedPackages = new Set(packageIds);
    const left = [...previous ?? []].filter((id) => !mcpPublishedPackages!.has(id));
    for (const id of left) mcpPackageDepartures.set(id, (mcpPackageDepartures.get(id) ?? 0) + 1);
    if (left.length) bumpMcpPolicy();
}

/**
 * The service period of a server's package: it moves each time the package leaves. An endpoint, host or ticket of an earlier
 * period stays ended when the package comes back, perhaps with another owner.
 */
export function mcpPackageServicePeriod(server: string, periods: ReadonlyMap<string, number> = mcpPackageDepartures): number {
    const packageId = /^pkg:([^/]+)\//.exec(server)?.[1];
    return packageId === undefined ? 0 : periods.get(packageId) ?? 0;
}

/** The service periods now, for a session that is composed over several awaits. */
export function captureMcpServicePeriods(): ReadonlyMap<string, number> {
    return new Map(mcpPackageDepartures);
}

/** Whether the package of a "pkg:<packageId>/<name>" server is in service (any other server: yes; never said: yes). */
export function mcpPackageInService(server: string): boolean {
    const packageId = /^pkg:([^/]+)\//.exec(server)?.[1];
    return packageId === undefined || mcpPublishedPackages === null || mcpPublishedPackages.has(packageId);
}

/** Does the server serve this exact caller id? Membership only restricts: the per-method row still decides. */
export function mcpServerServes(server: string, callerIdentityId: string | null | undefined): boolean {
    if (typeof callerIdentityId !== "string" || callerIdentityId === "") return false;
    const members = mcpServerMembers(server);
    return members === null || members.includes(callerIdentityId);
}

/** Called synchronously after each publication (and each row change) with the new generation. Answers the unsubscribe. */
export function onMcpToolPolicyPublished(listener: (generation: number) => void): () => void {
    mcpPolicyListeners.add(listener);
    return () => { mcpPolicyListeners.delete(listener); };
}

/**
 * Publish one MCP policy snapshot: the catalog's transport bindings and, when given, a complete replacement of the
 * per-method rows. Both are built and validated together against the sealed registry (malformed or retired rows,
 * unregistered ids, a deployment server missing from the catalog, a malformed binding: IDENTITY_REGISTRY_INVALID; a
 * STDIO server whose methods do not share one runAs: MCP_STDIO_RUN_AS_CONFLICT) and then installed at once under a new
 * generation. A rejected publication changes nothing: the last valid rows, bindings and generation stay in force.
 * Omitted parts keep their current value. Answers the new generation.
 */
export function publishMcpToolPolicy(input: { catalog?: Readonly<Record<string, McpTransportBinding>>; rows?: McpToolIdentityManifest;
    members?: Readonly<Record<string, readonly string[]>> }): number {
    // The first read seals the registry, as every other read does.
    identityRegistry();
    if (!sealed) throw invalid("an MCP policy is published after sealIdentityRegistry().");
    if (!input || typeof input !== "object" || (input.catalog === undefined && input.rows === undefined)) {
        throw invalid("publishMcpToolPolicy needs a catalog, rows or both.");
    }
    let rows: ReadonlyMap<string, ReadonlyMap<string, StoredToolIdentityRow>> = mcpToolRows;
    if (input.rows !== undefined) {
        if (input.rows === null || typeof input.rows !== "object" || Array.isArray(input.rows)) throw invalid("mcpServers must be an object keyed by MCP server id.");
        const staged = new Map<string, ReadonlyMap<string, StoredToolIdentityRow>>();
        for (const [server, entry] of Object.entries(input.rows)) staged.set(server, normalizeMcpServer(server, entry));
        rows = staged;
    }
    let bindings: ReadonlyMap<string, PublishedMcpBinding> = mcpPublishedBindings;
    if (input.catalog !== undefined) {
        if (input.catalog === null || typeof input.catalog !== "object" || Array.isArray(input.catalog)) throw invalid("the MCP catalog must be an object keyed by canonical server id.");
        const staged = new Map<string, PublishedMcpBinding>();
        for (const [id, entry] of Object.entries(input.catalog)) {
            parseMcpServerId(id, `MCP catalog ${id}`);
            const binding = normalizeMcpBinding(id, entry);
            staged.set(id, Object.freeze({ binding, fingerprint: mcpBindingFingerprint(binding) }));
        }
        bindings = staged;
    }
    // Membership is published with the catalog it describes: a catalog without it clears it (no server-level restriction).
    let members: ReadonlyMap<string, readonly string[]> | null = input.catalog !== undefined ? null : mcpPublishedMembers;
    if (input.members !== undefined) {
        if (input.members === null || typeof input.members !== "object" || Array.isArray(input.members)) throw invalid("MCP members must be an object keyed by canonical server id.");
        const registry = sealed!;
        const staged = new Map<string, readonly string[]>();
        for (const [id, list] of Object.entries(input.members)) {
            if (!bindings.has(id)) throw invalid(`MCP members name ${JSON.stringify(id)}, which is not in the published catalog.`);
            if (!Array.isArray(list) || !list.every((item) => typeof item === "string" && registry.get(item)) || new Set(list).size !== list.length) {
                throw invalid(`MCP members of ${id} must be distinct registered identity ids; got ${JSON.stringify(list)}.`);
            }
            staged.set(id, Object.freeze([...list]));
        }
        members = staged;
    }
    const catalog: Record<string, McpToolIdentityCatalogEntry> = {};
    for (const [id, published] of bindings) catalog[id] = { transport: published.binding.transport };
    throwMcpFailures(mcpToolIdentityFailures(catalog, rows));
    if (rows !== mcpToolRows) {
        mcpToolRows.clear();
        for (const [server, serverRows] of rows) mcpToolRows.set(server, serverRows);
    }
    mcpPublishedBindings = bindings;
    mcpPublishedMembers = members;
    bumpMcpPolicy();
    return mcpPolicyGeneration;
}

// ── Root admissions ────────────────────────────────────────────────

/** The create boundary's proof that this process resolved and bind-checked a new root's binding (opaque). */
export interface IdentityRootAdmission {
    readonly sessionId: string;
    readonly identityId: string;
    readonly fingerprint: string;
}

const rootAdmissions = new WeakSet<object>();

/**
 * @internal Issued by the authoritative create boundary after resolveCreate bind-checked `identityId` for the new
 * root `sessionId`; the catalog accepts an owner-bound parentless create only with one (or an explicit trusted
 * bootstrap). A value not issued here, or issued for another session, identity or configuration, is no admission.
 */
export function admitIdentityRoot(sessionId: string, identityId: string): IdentityRootAdmission {
    const admission = Object.freeze({ sessionId, identityId, fingerprint: identityRegistry().fingerprint });
    rootAdmissions.add(admission);
    return admission;
}

/** True when `admission` was issued by admitIdentityRoot for exactly this session and identity under this configuration. */
export function isAdmittedIdentityRoot(admission: unknown, sessionId: string, identityId: string | null): boolean {
    if (typeof admission !== "object" || admission === null || !rootAdmissions.has(admission)) return false;
    const a = admission as IdentityRootAdmission;
    return a.sessionId === sessionId && identityId !== null && a.identityId === identityId && a.fingerprint === identityRegistry().fingerprint;
}

/** @internal Tests only. */
export function resetIdentityRegistryForTests(): void {
    pending = emptyPending();
    sealed = null;
    registrationFailure = null;
    toolIdentityRows.clear();
    mcpToolRows.clear();
    mcpPublishedBindings = new Map();
    mcpPublishedMembers = null;
    mcpPublishedPackages = null;
    mcpPackageDepartures.clear();
    bumpMcpPolicy();
    builtinToolNames.clear();
    validatedToolIdentities = null;
    legacyToolSets = null;
}
