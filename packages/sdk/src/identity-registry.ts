/**
 * Logical identities: the names a session runs under, registered by the deployment's trusted startup code and sealed
 * before plugins, MCP servers or requests load.
 *
 * A deployment calls registerIdentity() once per identity and names its session-interaction rule with
 * registerInteractionPolicy() or declareNoInteractionPolicy(). The worker, the portal and the MCP server seal the
 * registry before they load anything else; a registration after that throws. A deployment that registers nothing gets
 * exactly one identity: the implicit "default", on the worker's own credentials. PilotSwarm never registers "user"
 * itself: a deployment that enables Run-as-me registers it (registerUserIdentity(), the owner-bound identity on the
 * owner-token broker with today's interaction rule, or its own registerIdentity() of an owner-token-broker identity).
 * The registry is the only switch: no setting turns Run-as-me on or off.
 *
 * In this version identities are declarations: the registry decides which identity a new root binds to (discovery and
 * create), whether its tree may be shared, and whether two sessions may interact. Credential dispatch is unchanged: an
 * identity whose provider is neither the worker's own credentials nor the owner-token broker cannot be bound yet.
 */
import { createHash } from "node:crypto";
import { DEFAULT_IDENTITY_MODE, IdentitySessionError, identityPlatformRefusal, type IdentityPlatformStorage, type SessionIdentityMode } from "./identity-base.js";
import {
    sessionInteractionPermits, setUserSessionSettingsRunAsMeProbe, type InteractionParty, type UserSessionSettings, userSessionSettings,
    userSessionSettingsForSeal,
} from "./user-session-settings.js";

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
    [IDENTITY_SELECTOR_CONFLICT]: "Identity selectors disagree. Send identityId alone.",
    [IDENTITY_NOT_BINDABLE]: "This identity is not available for binding.",
    [IDENTITY_UNAVAILABLE]: "Identity setup is incomplete.",
    [IDENTITY_BINDING_IMMUTABLE]: "A session's identity cannot change.",
    [IDENTITY_BIND_CHECK_UNAVAILABLE]: "Identity selection is temporarily unavailable.",
} as const);

const IDENTITY_ERROR_STATUS: Readonly<Record<keyof typeof IDENTITY_ERROR_MESSAGES, number>> = Object.freeze({
    [IDENTITY_SELECTOR_INVALID]: 400,
    [IDENTITY_SELECTOR_CONFLICT]: 400,
    [IDENTITY_NOT_BINDABLE]: 403,
    [IDENTITY_UNAVAILABLE]: 409,
    [IDENTITY_BINDING_IMMUTABLE]: 409,
    [IDENTITY_BIND_CHECK_UNAVAILABLE]: 503,
});

/** The bind error with its fixed status, code and message; IDENTITY_UNAVAILABLE also carries the fixed fix. */
export function identityBindError(code: keyof typeof IDENTITY_ERROR_MESSAGES): IdentitySessionError {
    const error = new IdentitySessionError(IDENTITY_ERROR_MESSAGES[code], code, IDENTITY_ERROR_STATUS[code]);
    if (code === IDENTITY_UNAVAILABLE) Object.defineProperty(error, "fix", { value: BIND_SETUP_FIX, enumerable: true });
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

/** True for one of the fixed identity-selection errors above. */
export function isIdentityBindError(error: unknown): error is IdentitySessionError & { fix?: string } {
    return error instanceof IdentitySessionError && Object.hasOwn(IDENTITY_ERROR_MESSAGES, error.code);
}

/** Identity ids: 1-40 characters of [a-z0-9-], exact match. */
export const IDENTITY_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
const REFUSAL_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

/** Legacy row sentinels (migration 0116); never registrable (ids have no "@"). The default one's pin target is "default". */
export const LEGACY_DEFAULT_IDENTITY = "@legacy-default";
export const LEGACY_USER_IDENTITY = "@legacy-user";
export const LEGACY_IDENTITY_SENTINELS = Object.freeze([LEGACY_DEFAULT_IDENTITY, LEGACY_USER_IDENTITY] as const);
export type LegacyIdentitySentinel = typeof LEGACY_IDENTITY_SENTINELS[number];

/** Implicit identity of a deployment that registers nothing. */
export const IMPLICIT_IDENTITY_ID = "default";
/** The owner-bound Run-as-me identity a deployment registers with registerUserIdentity(); PilotSwarm never adds it itself. */
export const TRANSITIONAL_USER_IDENTITY_ID = "user";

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

/** The owner-token broker that today's Run-as-me sessions use (delegated, owner-bound). Exact object, as above. */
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
}

export type IdentityBindPrerequisiteResult = { ok: true } | { ok: false; code: typeof BIND_SETUP_REQUIRED };

export interface IdentityPolicy {
    /** New roots record the creating principal as owner; only that principal reaches the tree. */
    ownerBound?: boolean;
    /** private: the tree is created private and can never be shared or widened. Owner-bound identities must say private. */
    sharing?: "allowed" | "private";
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
    provider: IdentityTokenProvider;
    default?: boolean;
    policy?: IdentityPolicy;
}

export interface RegisteredIdentity {
    readonly id: string;
    readonly label: string;
    /** Present only when the registration gave one, trimmed. */
    readonly description?: string;
    readonly default: boolean;
    readonly provider: IdentityTokenProvider;
    readonly providerKind: IdentityProviderKind;
    readonly ownerBound: boolean;
    readonly sharing: "allowed" | "private";
    readonly policy: Readonly<IdentityPolicy>;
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
    identities: Array<{ id: string; label: string; default: boolean; description?: string }
        | { id: string; label: string; default: boolean; description?: string; available: false; unavailableReason: typeof BIND_SETUP_REQUIRED; fix: typeof BIND_SETUP_FIX }>;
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
    /** True when the deployment registered no identity of its own: the implicit default (and registerUserIdentity's user). */
    readonly implicit: boolean;
    /** rule: a registered rule; none: declared or implicit absence; transitional: today's rule for the transitional user. */
    readonly interactionMode: "rule" | "none" | "transitional";
    ids(): string[];
    get(id: unknown): RegisteredIdentity | null;
    defaultIdentity(): RegisteredIdentity;
    /** The identity a legacy sentinel maps to before the CMS pin is read; null when there is no single compatible one. */
    legacyCandidate(sentinel: LegacyIdentitySentinel): RegisteredIdentity | null;
    /** The compatibility projection: owner-token broker identities are "user", everything else "default". */
    projectedMode(id: string): SessionIdentityMode;
    listBindable(principal: IdentityBindPrincipal | null, ctx: IdentityBindContext): ListBindableIdentitiesResult;
    /**
     * The identity a create binds to, bind-checked. `bindCheck: false` resolves the target only (syntax, unknown,
     * conflict), for an early route decision; the authoritative create boundary always checks.
     */
    resolveCreate(selection: IdentitySelection, principal: IdentityBindPrincipal | null, ctx: IdentityBindContext,
        opts?: { legacyPins?: LegacyIdentityPins | null; bindCheck?: boolean }): RegisteredIdentity;
    /** F2, then F3, then the sealed rule. `settings` is read only by the transitional rule (today's interaction setting). */
    interaction(caller: InteractionPartyRef, target: InteractionPartyRef, kind: InteractionKind,
        opts?: { settings?: Pick<UserSessionSettings, "interaction"> }): InteractionDecision;
}

/** CMS-recorded mapping of legacy sentinels to registered identity ids (migration 0116 pin rule). */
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
    /** registerUserIdentity(): PilotSwarm's owner-bound "user" next to the implicit default. */
    user: boolean;
    /** configureDefaultIdentity(): the implicit default's display label (trimmed); null keeps the neutral label. */
    defaultLabel: string | null;
}

/** The implicit default's label when the deployment does not configure one. */
export const IMPLICIT_IDENTITY_LABEL = "Default";

function emptyPending(): PendingState {
    return { identities: [], interaction: null, user: false, defaultLabel: null };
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
    if (typeof reg.label !== "string" || !reg.label.trim() || reg.label.length > 80) throw invalid(`identity ${reg.id} needs a label of 1-80 characters.`);
    if (reg.description !== undefined) {
        const text = typeof reg.description === "string" ? reg.description.trim() : null;
        // eslint-disable-next-line no-control-regex
        if (text === null || text.length < 1 || text.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(text)) {
            throw invalid(`identity ${reg.id}: description must be text of 1-200 characters without control characters.`);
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
    if (policy?.sharing !== undefined && policy.sharing !== "allowed" && policy.sharing !== "private") {
        throw invalid(`identity ${reg.id}: policy.sharing must be "allowed" or "private".`);
    }
    if (policy?.canBind !== undefined && typeof policy.canBind !== "function") throw invalid(`identity ${reg.id}: policy.canBind must be a function.`);
    if (policy?.bindPrerequisite !== undefined && typeof policy.bindPrerequisite !== "function") {
        throw invalid(`identity ${reg.id}: policy.bindPrerequisite must be a function.`);
    }
}

/** Register one identity. Trusted startup code only; throws once the registry is sealed. */
export function registerIdentity(reg: IdentityRegistration): void {
    if (sealed) throw sealedError();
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
 * Set the display label of the implicit "default" identity (for example "As Cluster"). Trusted startup code only, once,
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

/**
 * Enable Run-as-me: register PilotSwarm's owner-bound "user" identity (label "Run as me", the owner-token broker,
 * private) next to the implicit "default", with today's interaction rule (PILOTSWARM_USER_SESSION_INTERACTION). Trusted
 * startup code only, once; throws once the registry is sealed. A deployment that registers its own identities with
 * registerIdentity() registers its owner-token-broker identity there instead (mixing the two refuses at seal).
 */
export function registerUserIdentity(): void {
    if (sealed) throw sealedError();
    latched(() => {
        if (pending.user) throw invalid(`identity ${TRANSITIONAL_USER_IDENTITY_ID} is registered twice.`);
        pending.user = true;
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

function freezeIdentity(reg: IdentityRegistration): RegisteredIdentity {
    const policy = Object.freeze({ ...(reg.policy ?? {}) });
    return Object.freeze({
        id: reg.id,
        label: reg.label,
        ...(typeof reg.description === "string" ? { description: reg.description.trim() } : {}),
        default: reg.default === true,
        provider: reg.provider,
        providerKind: identityProviderKind(reg.provider),
        ownerBound: policy.ownerBound === true,
        sharing: policy.sharing ?? "allowed",
        policy,
    });
}

function fnSource(fn: unknown): string | null {
    return typeof fn === "function" ? Function.prototype.toString.call(fn) : null;
}

/** The policy's non-function data, in a stable order; a value JSON cannot express refuses (startup error). */
function policyData(policy: Readonly<IdentityPolicy>): unknown {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(policy).sort()) {
        const value = policy[key];
        if (typeof value === "function") continue;
        let text: string | undefined;
        try { text = JSON.stringify(value); } catch { text = undefined; }
        if (text === undefined) throw invalid(`identity policy field ${key} cannot be part of the sealed configuration.`);
        out[key] = JSON.parse(text);
    }
    return out;
}

function fingerprintOf(identities: readonly RegisteredIdentity[], interaction: InteractionDeclaration | "transitional", interactionSetting: string | null): string {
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
        interaction: interaction === "transitional"
            ? ["transitional", interactionSetting]
            : interaction.kind === "rule"
                ? ["rule", fnSource(interaction.rule), [...interaction.codes].sort(), interaction.version,
                    // Only present when configured, so a deployment without it keeps its fingerprint.
                    ...(interaction.canMessage ? [["canMessage", fnSource(interaction.canMessage)]] : [])]
                : ["none"],
    };
    return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

export interface SealIdentityRegistryOptions {
    /** Defaults to process.env; the user identity's bind rule reads the platform refusal from it. */
    env?: Record<string, string | undefined>;
    /** The interaction setting the transitional rule reads (today's PILOTSWARM_USER_SESSION_INTERACTION). */
    settings?: Pick<UserSessionSettings, "interaction">;
}

function bindCheckFailed(): IdentitySessionError {
    return identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE);
}

function buildSealed(state: PendingState, opts: SealIdentityRegistryOptions): SealedIdentityRegistry {
    const env = opts.env ?? process.env;
    const implicit = state.identities.length === 0;
    let registrations = state.identities;
    let interaction: InteractionDeclaration | "transitional";
    if (state.defaultLabel !== null && !implicit) throw implicitOnlyLabel();
    if (state.user && !implicit) {
        throw invalid(`registerUserIdentity() adds ${TRANSITIONAL_USER_IDENTITY_ID} to the implicit default; a deployment that registers its own identities registers it with registerIdentity().`);
    }
    if (implicit) {
        if (state.interaction) throw invalid("an interaction rule was declared but no identity was registered.");
        // Nothing registered: exactly { default }. PilotSwarm adds "user" only when the deployment asked for it.
        registrations = [{ id: IMPLICIT_IDENTITY_ID, label: state.defaultLabel ?? IMPLICIT_IDENTITY_LABEL, provider: AMBIENT_PROVIDER, default: true, policy: { sharing: "allowed" } }];
        if (state.user) {
            registrations.push({
                id: TRANSITIONAL_USER_IDENTITY_ID,
                label: "Run as me",
                provider: OWNER_TOKEN_BROKER_PROVIDER,
                default: false,
                policy: {
                    ownerBound: true,
                    sharing: "private",
                    // Today's rule: the platform able to keep tokens apart, and a signed-in principal.
                    canBind: (principal) => identityPlatformRefusal(env) === null && signedIn(principal),
                },
            });
        }
        interaction = "transitional";
    } else {
        if (!state.interaction) {
            throw invalid("identities are registered but the interaction rule is not named: call registerInteractionPolicy() or declareNoInteractionPolicy().");
        }
        interaction = state.interaction;
    }
    const identities = registrations.map(freezeIdentity);
    const defaults = identities.filter((identity) => identity.default);
    if (defaults.length !== 1) throw invalid(`exactly one identity must be the default; ${defaults.length} are.`);
    for (const identity of identities) {
        if (identity.ownerBound && identity.policy.sharing !== "private") {
            throw invalid(`identity ${identity.id} is owner-bound and must declare sharing: "private".`);
        }
        if (identity.providerKind === "ambient" && identity.ownerBound) {
            throw invalid(`identity ${identity.id} uses the worker's credentials and cannot be owner-bound.`);
        }
        if (identity.providerKind === "owner-token-broker" && !identity.ownerBound) {
            throw invalid(`identity ${identity.id} uses the owner-token broker and must be owner-bound.`);
        }
    }
    const byId = new Map(identities.map((identity) => [identity.id, identity] as const));
    const defaultIdentity = defaults[0];
    const runAsMe = identities.some((identity) => identity.providerKind === "owner-token-broker");
    const interactionSetting = interaction === "transitional" ? (opts.settings ?? userSessionSettingsForSeal(runAsMe)).interaction : null;
    const fingerprint = fingerprintOf(identities, interaction, interactionSetting);
    const interactionMode: SealedIdentityRegistry["interactionMode"] = interaction === "transitional" ? "transitional" : interaction.kind;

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
        projectedMode: (id) => (byId.get(id)?.providerKind === "owner-token-broker" ? "user" : DEFAULT_IDENTITY_MODE),

        listBindable(principal, ctx) {
            try {
                // Filter the whole candidate set first; prerequisites run only on what the caller may see.
                const visible = ordered().filter((identity) => !withheld(identity, ctx) && bindable(identity, principal, ctx));
                const rows = visible.map((identity) => {
                    const shown = { id: identity.id, label: identity.label, default: identity.default,
                        ...(identity.description !== undefined ? { description: identity.description } : {}) };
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

        interaction(caller, target, kind, decideOpts) {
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
                const canMessage = interaction !== "transitional" && interaction.kind === "rule" ? interaction.canMessage : undefined;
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
            if (interaction === "transitional") {
                const asLegacy = (party: InteractionRuleParty): InteractionParty => party.ownerBound
                    ? { identityMode: "user", identity: party.principal ?? null, rootSessionId: party.rootSessionId }
                    : { identityMode: DEFAULT_IDENTITY_MODE };
                // The setting sealed (and fingerprinted) at startup. A registry sealed from the process settings refuses
                // (fail closed) once the live setting no longer equals it, rather than deciding under a configuration it
                // did not seal. Explicit seal or per-call settings are in-process test overrides (no production caller).
                if (!decideOpts?.settings && !opts.settings && userSessionSettings().interaction !== interactionSetting) {
                    return refuse(IDENTITY_INTERACTION_UNAVAILABLE);
                }
                const setting = decideOpts?.settings?.interaction ?? interactionSetting;
                return sessionInteractionPermits(asLegacy(callerParty), asLegacy(targetParty), { interaction: setting as UserSessionSettings["interaction"] })
                    ? { allow: true }
                    : refuse(IDENTITY_INTERACTION_REFUSED);
            }
            if (interaction.kind === "none") return { allow: true };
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
    if (registrationFailure) throw invalid(`a registration failed before startup sealed the registry: ${registrationFailure}`);
    const state = pending;
    // Tool identity declarations are checked after the seal (validateToolIdentityDeclarations), against what the
    // process actually defines.
    sealed = latched(() => buildSealed(state, opts));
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

/** This process's sealed registry; the first read seals it (an SDK client without a worker or portal). */
export function identityRegistry(): SealedIdentityRegistry {
    return sealed ?? sealIdentityRegistry();
}

/** True once this process's registry is sealed. */
export function identityRegistrySealed(): boolean {
    return sealed !== null;
}

/**
 * True when this process's sealed registry lists an owner-bound identity on the owner-token broker: Run-as-me sessions
 * exist only then. The registry decides; no setting does. The first read seals the registry.
 */
export function runAsMeRegistered(registry: SealedIdentityRegistry = identityRegistry()): boolean {
    return registry.ids().some((id) => registry.get(id)?.providerKind === "owner-token-broker");
}
// The Run-as-me settings (PILOTSWARM_USER_SESSION_*) are read only for a registry that lists Run-as-me.
setUserSessionSettingsRunAsMeProbe(() => runAsMeRegistered());

/**
 * @internal Startup only (worker, portal, telemetry, redaction): whether this process's registry lists Run-as-me, read
 * without sealing it. Sealed: the sealed answer. Not yet sealed: whether a pending registration adds an owner-token-broker
 * identity (registerUserIdentity() or registerIdentity()). It decides nothing the sealed registry does not decide again.
 */
export function runAsMeConfigured(): boolean {
    if (sealed) return runAsMeRegistered(sealed);
    return pending.user || pending.identities.some((reg) => identityProviderKind(reg.provider) === "owner-token-broker");
}

/**
 * Null when identity sessions may be created/started; otherwise the refusal, always containing "identity sessions are
 * disabled": the sealed registry lists no Run-as-me identity, or the platform cannot keep its tokens apart.
 */
export function identitySessionsDisabledReason(
    env: Record<string, string | undefined> = process.env,
    opts?: { useManagedIdentity?: boolean; storage?: IdentityPlatformStorage | null; catalog?: unknown },
): string | null {
    if (!runAsMeRegistered()) return "identity sessions are disabled (no Run-as-me identity is registered)";
    const refusal = identityPlatformRefusal(env, opts);
    return refusal ? `identity sessions are disabled: ${refusal}` : null;
}

/**
 * True when creating identity sessions is enabled: the sealed registry lists a Run-as-me identity AND the platform (per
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
 * Who may call one tool binding and which identity it runs as. Trusted code declares it (declareToolIdentity); agent
 * definitions, packages, MCP advertisements and tool arguments cannot.
 *
 * - callableFrom: the registered identity ids that may call the binding. [] is a deliberate deny-all, the default
 *   identity included; it is never read as omission.
 * - runAs: "none" (credential-free: no identity, no token), "inherit" (the caller's own identity) or a registered
 *   identity id (exact). The escapes "exact:none" and "exact:inherit" name the identities literally called none and
 *   inherit. Caller and pair ids are always raw ids.
 * - allowedPairs: explicit [caller, executor] grants local to this binding, for an exact runAs whose target is not the
 *   caller. Omitted: no grant.
 *
 * Dispatch enforces them before every handler (tool-identity-check.ts): the caller first, then the executor.
 */
export interface ToolIdentityDeclaration {
    readonly callableFrom: readonly string[];
    readonly runAs: string;
    readonly allowedPairs?: readonly (readonly [string, string])[];
}

/** The executor of a binding: credential-free, the caller's own identity, or one registered identity. */
export type ToolRunAs = { readonly kind: "none" } | { readonly kind: "inherit" } | { readonly kind: "exact"; readonly id: string };

/** builtin: PilotSwarm and Copilot CLI built-ins; tool: deployment tools; mcp: MCP servers (one row per server). */
export type ToolBindingOrigin = "builtin" | "tool" | "mcp";

/** The effective, normalized declaration of one canonical binding. */
export interface EffectiveToolIdentityDeclaration {
    /** The canonical binding key: "builtin:<name>", "tool:<name>" or "mcp:<server>". */
    readonly binding: string;
    readonly origin: ToolBindingOrigin;
    readonly name: string;
    readonly callableFrom: readonly string[];
    readonly runAs: ToolRunAs;
    /** tool and mcp: the declared pairs. builtin: the derived (caller, default) pair of each effective caller. */
    readonly allowedPairs: readonly (readonly [string, string])[];
    /**
     * declared: a trusted declaration. builtin: the fixed default of a built-in. override: a built-in whose callers
     * toolScopeOverrides replaces. omitted: a known binding without a declaration (callable from and run as the
     * default identity, for compatibility).
     */
    readonly source: "declared" | "builtin" | "override" | "omitted";
}

/**
 * Sparse replacement of built-in caller lists, keyed by built-in name. A present key must be an array of registered
 * identity ids and replaces the whole list ([] admits nobody, the default identity included); an absent key keeps
 * ["default"]. A built-in always runs as the default identity: an override cannot change the executor or add pairs.
 */
export type ToolScopeOverrides = Readonly<Partial<Record<string, readonly string[]>>>;

/** What startup validation checks the declarations against: the bindings this process actually defines. */
export interface ToolIdentityInventory {
    /** Built-in names (PilotSwarm and Copilot CLI built-ins), without the "builtin:" prefix. */
    readonly builtins: readonly string[];
    /** Deployment tool names, without the "tool:" prefix. */
    readonly tools: readonly string[];
    /** MCP server names, without the "mcp:" prefix. */
    readonly mcpServers: readonly string[];
    readonly toolScopeOverrides?: ToolScopeOverrides | null;
}

const BINDING_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const EXACT_ESCAPE_PREFIX = "exact:";
const RUN_AS_OPERATORS = new Set(["none", "inherit"]);
const DECLARATION_FIELDS = new Set(["callableFrom", "runAs", "allowedPairs"]);
/** Fields of the retired identityScope metadata: a declaration carrying one mixes the old and new shapes. */
const OLD_SCOPE_FIELDS = ["identityScope", "scope", "identityScopes"];
const MIGRATION_HINT = "declare { callableFrom, runAs, allowedPairs? } instead of the retired identityScope "
    + "(\"none\" | \"inherit\" | a list): choose the caller ids explicitly and runAs \"none\", \"inherit\" or an identity id";

interface StoredToolIdentityRow {
    readonly callableFrom: readonly string[];
    readonly runAs: ToolRunAs;
    readonly allowedPairs: readonly (readonly [string, string])[];
}

/** Trusted declarations of deployment tools and MCP servers, by canonical binding. */
const toolIdentityRows = new Map<string, StoredToolIdentityRow>();
/** Built-in names PilotSwarm code declared (builtinToolIdentity). */
const builtinToolNames = new Set<string>();
/** The inventory and overrides of the last successful validation; null before one. */
let validatedToolIdentities: {
    builtins: ReadonlySet<string>;
    tools: ReadonlySet<string>;
    mcpServers: ReadonlySet<string>;
    overrides: ReadonlyMap<string, readonly string[]>;
} | null = null;

function parseBindingName(origin: string, name: string, where: string): string {
    if (origin === "mcp" && name.includes("/")) {
        throw invalid(`${where}: MCP identity declarations are per server; a method-qualified key is not accepted (declare "mcp:<server>"; method allowlists stay separate).`);
    }
    if (!BINDING_NAME_PATTERN.test(name)) throw invalid(`${where}: the name must be 1-128 characters of [A-Za-z0-9_.-].`);
    return name;
}

function parseBinding(binding: unknown): { origin: ToolBindingOrigin; name: string } {
    const text = typeof binding === "string" ? binding : "";
    const at = text.indexOf(":");
    const origin = at > 0 ? text.slice(0, at) : "";
    if (origin !== "builtin" && origin !== "tool" && origin !== "mcp") {
        throw invalid(`binding ${JSON.stringify(binding)} must be "builtin:<name>", "tool:<name>" or "mcp:<server>".`);
    }
    return { origin, name: parseBindingName(origin, text.slice(at + 1), `binding ${text}`) };
}

function parseRunAs(value: unknown, where: string): ToolRunAs {
    if (typeof value !== "string") throw invalid(`${where}: runAs is missing or not a string ("none", "inherit" or an identity id).`);
    if (RUN_AS_OPERATORS.has(value)) return Object.freeze({ kind: value as "none" | "inherit" });
    if (value.startsWith(EXACT_ESCAPE_PREFIX)) {
        const id = value.slice(EXACT_ESCAPE_PREFIX.length);
        if (!RUN_AS_OPERATORS.has(id)) {
            throw invalid(`${where}: runAs ${JSON.stringify(value)} is not valid; "exact:" only escapes the identities named none and inherit (name any other identity directly).`);
        }
        return Object.freeze({ kind: "exact", id });
    }
    if (!IDENTITY_ID_PATTERN.test(value)) throw invalid(`${where}: runAs ${JSON.stringify(value)} is not "none", "inherit" or an identity id.`);
    return Object.freeze({ kind: "exact", id: value });
}

function parseIdList(value: unknown, where: string, field: string): readonly string[] {
    if (!Array.isArray(value)) throw invalid(`${where}: ${field} must be an array of identity ids ([] admits nobody).`);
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
    const extra = Object.keys(record).filter((key) => !DECLARATION_FIELDS.has(key));
    if (extra.length) throw invalid(`${where}: unknown field ${extra.join(", ")} (allowed: callableFrom, runAs, allowedPairs).`);
    if (!Object.hasOwn(record, "callableFrom")) throw invalid(`${where}: callableFrom is missing ([] admits nobody).`);
    const callableFrom = parseIdList(record.callableFrom, where, "callableFrom");
    const runAs = parseRunAs(record.runAs, where);
    const pairs: (readonly [string, string])[] = [];
    if (record.allowedPairs !== undefined) {
        if (!Array.isArray(record.allowedPairs)) throw invalid(`${where}: allowedPairs must be an array of [caller, executor] pairs.`);
        if (runAs.kind !== "exact" && record.allowedPairs.length) {
            throw invalid(`${where}: allowedPairs apply only to an exact runAs; runAs ${runAs.kind} has no other executor.`);
        }
        const seen = new Set<string>();
        for (const pair of record.allowedPairs as unknown[]) {
            if (!Array.isArray(pair) || pair.length !== 2 || pair.some((id) => typeof id !== "string" || !IDENTITY_ID_PATTERN.test(id))) {
                throw invalid(`${where}: allowedPairs entry ${JSON.stringify(pair)} must be [caller id, executor id].`);
            }
            const [caller, executor] = pair as [string, string];
            if (runAs.kind === "exact" && executor !== runAs.id) {
                throw invalid(`${where}: allowedPairs entry [${caller}, ${executor}] conflicts with runAs ${runAs.id}; a pair's executor is the binding's runAs.`);
            }
            if (caller === executor) throw invalid(`${where}: allowedPairs entry [${caller}, ${executor}] is redundant; a caller always runs as itself.`);
            const key = `${caller}\u0000${executor}`;
            if (seen.has(key)) throw invalid(`${where}: allowedPairs names [${caller}, ${executor}] twice (duplicate).`);
            seen.add(key);
            pairs.push(Object.freeze([caller, executor] as const));
        }
    }
    return Object.freeze({ callableFrom, runAs, allowedPairs: Object.freeze(pairs) });
}

/** Every identity a row names (callers, exact target, both pair endpoints) that the registry does not list. */
function unregisteredIds(row: StoredToolIdentityRow, registry: SealedIdentityRegistry): string[] {
    const ids = [...row.callableFrom, ...(row.runAs.kind === "exact" ? [row.runAs.id] : []), ...row.allowedPairs.flat()];
    return [...new Set(ids.filter((id) => !registry.get(id)))];
}

function sameRow(a: StoredToolIdentityRow, b: StoredToolIdentityRow): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Declare who may call a deployment tool ("tool:<name>") or an MCP server ("mcp:<server>") and which identity it runs
 * as. Trusted startup code only. A binding declared twice with a different declaration, a malformed row, the retired
 * identityScope shape or a built-in binding throws IDENTITY_REGISTRY_INVALID; once the registry is sealed, an
 * unregistered id throws at once as well. validateToolIdentityDeclarations() checks every row at startup.
 */
export function declareToolIdentity(binding: string, declaration: ToolIdentityDeclaration): void {
    const { origin } = parseBinding(binding);
    if (origin === "builtin") {
        throw invalid(`${binding}: built-ins are declared by PilotSwarm and always run as the default identity; change their callers with the worker's toolScopeOverrides.`);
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
 * callable from the default identity unless toolScopeOverrides replaces its callers. Returns its binding key.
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

/** @internal True when a tool object was defined by PilotSwarm (declareBuiltinToolIdentities): its binding is "builtin:<name>". */
export function isBuiltinToolDefinition(tool: unknown): boolean {
    return Boolean(tool && typeof tool === "object" && (tool as Record<symbol, unknown>)[BUILTIN_TOOL_ORIGIN] === true);
}

function effectiveDeclaration(binding: string, origin: ToolBindingOrigin, name: string, defaultId: string): EffectiveToolIdentityDeclaration | null {
    const defaultExact: ToolRunAs = Object.freeze({ kind: "exact", id: defaultId });
    if (origin === "builtin") {
        if (!builtinToolNames.has(name) && !validatedToolIdentities?.builtins.has(name)) return null;
        const override = validatedToolIdentities?.overrides.get(name);
        const callableFrom = override ?? Object.freeze([defaultId]);
        return Object.freeze({
            binding, origin, name, callableFrom, runAs: defaultExact,
            allowedPairs: Object.freeze(callableFrom.map((caller) => Object.freeze([caller, defaultId] as const))),
            source: override ? "override" : "builtin",
        });
    }
    const row = toolIdentityRows.get(binding);
    if (row) return Object.freeze({ binding, origin, name, ...row, source: "declared" });
    const known = origin === "tool" ? validatedToolIdentities?.tools : validatedToolIdentities?.mcpServers;
    if (!known?.has(name)) return null;
    return Object.freeze({
        binding, origin, name, callableFrom: Object.freeze([defaultId]), runAs: defaultExact, allowedPairs: Object.freeze([]), source: "omitted",
    });
}

/**
 * The effective declaration of a canonical binding, or null for a binding this process does not know (a missing
 * catalog entry is not omission). A known binding without a declaration is callable from and runs as the default
 * identity. "default" here is the sealed registry's default identity; the first read seals the registry. A malformed
 * key (a method-qualified MCP key included) throws.
 */
export function toolIdentityDeclaration(binding: string): EffectiveToolIdentityDeclaration | null {
    const { origin, name } = parseBinding(binding);
    return effectiveDeclaration(binding, origin, name, identityRegistry().defaultIdentity().id);
}

/** Every known binding's effective declaration (declared rows, built-ins and the validated inventory), for listings. */
export function declaredToolIdentities(): ReadonlyMap<string, EffectiveToolIdentityDeclaration> {
    const defaultId = identityRegistry().defaultIdentity().id;
    const keys = new Set<string>([
        ...[...builtinToolNames, ...(validatedToolIdentities?.builtins ?? [])].map((name) => `builtin:${name}`),
        ...toolIdentityRows.keys(),
        ...[...(validatedToolIdentities?.tools ?? [])].map((name) => `tool:${name}`),
        ...[...(validatedToolIdentities?.mcpServers ?? [])].map((name) => `mcp:${name}`),
    ]);
    const out = new Map<string, EffectiveToolIdentityDeclaration>();
    for (const binding of [...keys].sort()) {
        const { origin, name } = parseBinding(binding);
        const effective = effectiveDeclaration(binding, origin, name, defaultId);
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
 * Startup validation of every tool identity declaration against the sealed registry and the bindings this process
 * defines. Every caller, exact target and pair endpoint must be registered, on [] rows too; a declared binding missing
 * from the inventory, a malformed or duplicate entry, or a bad toolScopeOverrides value (a non-array, an unknown or
 * non-built-in name, an unregistered or repeated id) fails with IDENTITY_REGISTRY_INVALID naming each binding and
 * reason. Nothing is installed on failure. On success the inventory and overrides become this process's effective
 * declarations. Never acquires a token.
 */
export function validateToolIdentityDeclarations(inventory: ToolIdentityInventory): ReadonlyMap<string, EffectiveToolIdentityDeclaration> {
    if (!sealed) throw invalid("tool identity declarations are validated after sealIdentityRegistry().");
    const registry = sealed;
    const errors: string[] = [];
    const input = (inventory && typeof inventory === "object" ? inventory : {}) as Partial<ToolIdentityInventory>;
    const builtins = inventoryNames(input.builtins, "builtin", "builtins", errors);
    const tools = inventoryNames(input.tools, "tool", "tools", errors);
    const mcpServers = inventoryNames(input.mcpServers, "mcp", "mcpServers", errors);

    for (const name of builtinToolNames) if (!builtins.has(name)) errors.push(`builtin:${name}: unknown built-in (not in the inventory).`);
    for (const [binding, row] of toolIdentityRows) {
        const { origin, name } = parseBinding(binding);
        if (!(origin === "tool" ? tools : mcpServers).has(name)) errors.push(`${binding}: unknown binding (not in the inventory).`);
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
                    const deployment = key.includes(":") || tools.has(key) || mcpServers.has(key);
                    errors.push(deployment
                        ? `${where}: not a built-in; deployment tools and MCP servers declare their callers with declareToolIdentity().`
                        : `${where}: unknown built-in.`);
                    continue;
                }
                const value = (raw as Record<string, unknown>)[key];
                if (!Array.isArray(value)) {
                    errors.push(`${where}: must be an array of identity ids ([] admits nobody); a built-in always runs as the default identity and takes no runAs or pairs.`);
                    continue;
                }
                let ids: readonly string[];
                try { ids = parseIdList(value, where, "the caller list"); } catch (error) {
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
    validatedToolIdentities = { builtins, tools, mcpServers, overrides };
    return declaredToolIdentities();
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
    builtinToolNames.clear();
    validatedToolIdentities = null;
}
