/**
 * Identity sessions: a session tree bound at its root to an exact registered identity name and its provider pin
 * (sessions.identity, sessions.identity_binding, migration 0127); an owner-bound tree also stores its owner pair. The identity is
 * bound at creation and never changes; the session cannot be shared, and it
 * can only be reached by its owner (portal) or from its own spawn tree
 * (agent tools). Children inherit the identity.
 *
 * Gate: the sealed identity registry. Identity sessions exist only when it lists
 * an owner-bound identity (an owner-bound identity on the owner-token broker,
 * registered by the deployment), unless the platform refuses identity mode
 * (managed identity database auth; see identityPlatformRefusal). Isolation of
 * rows that already are identity sessions applies regardless (fail closed).
 */
import { runInIdentityTree } from "./identity-stamp-guard.js";
import { isTransientCmsError } from "./cms-retry.js";
import { type InteractionParty, type UserSessionSettings } from "./user-session-settings.js";
import {
    identityBindError, identityRegistry, IDENTITY_UNAVAILABLE, runAsMeRegistered,
    type InteractionDecision, type InteractionKind, type InteractionPartyRef, type LegacyIdentityPins,
    type RegisteredIdentity,
} from "./identity-registry.js";
import { delegatedToolNames, identityRouteRefusal, identitySettingFlag, identityToolRoute, isIdentityFactsOffTool, registerDelegatedTool, toolCredentialClass, type IdentityToolPolicyContext } from "./identity-tool-policy.js";

export * from "./identity-base.js";
import {
    DEFAULT_IDENTITY_MODE, IDENTITY_FACTS_DISABLED, IDENTITY_SESSION_DENIED, IdentitySessionError, identityPlatformRefusal,
    LEGACY_PRIVATE_SHARING_REASON, OWNER_BOUND_LINK_REASON, READ_ONLY_SHARING_REASON, SHARING_ALLOWED, SHARING_DISABLED_BY_IDENTITY_POLICY, SharingDisabledError, sharingDisabled,
    type IdentitySharingLevel, type SessionIdentityMode, type SessionSharing,
} from "./identity-base.js";
// Whether owner-bound sessions exist is the sealed registry's answer.
export { identitySessionsDisabledReason, identitySessionsEnabled, runAsMeRegistered } from "./identity-registry.js";

export interface SessionIdentity {
    mode: SessionIdentityMode;
    provider: string | null;
    subject: string | null;
    rootSessionId: string | null;
    /** Immutable per catalog row (CMS 0127); a reused session ID gets a new one. */
    incarnation?: string | null;
    /** The stored identity name (CMS 0127): a registered id or a legacy sentinel. Absent on older catalogs. */
    identity?: string | null;
    /**
     * The provider binding key the tree was pinned to at root creation (CMS 0127), or null when none was pinned.
     * Absent (undefined) only from a catalog that does not report bindings.
     */
    binding?: string | null;
}

let legacyPins: LegacyIdentityPins | null = null;

/** The CMS's recorded legacy pins (migration 0129); the catalog sets them once it has read or recorded them. */
export function setLegacyIdentityPins(pins: LegacyIdentityPins | null): void {
    legacyPins = pins ? Object.freeze({ ...pins }) : null;
}

/** The pins this process uses for legacy sentinel rows, or null before a catalog recorded them. */
export function legacyIdentityPins(): LegacyIdentityPins | null {
    return legacyPins;
}

/**
 * The registered identity a stored row runs under: one lookup of its persisted name plus its immutable provider pin
 * (SealedIdentityRegistry.bindingOf). Null when it cannot be established: an unknown, malformed or sentinel name, a
 * custom provider (binding disabled), or a pin that is missing, NULL, legacy or another provider's. The stored mode
 * decides nothing (ASME-DELEAK); `mode` is accepted only so existing callers compile. Never falls back.
 */
export function resolveSessionIdentityId(stored: string | null | undefined, mode?: string | null, binding?: string | null): string | null {
    void mode;
    return identityRegistry().bindingOf(stored, binding)?.id ?? null;
}

/**
 * The compatibility mode projection of a stored row (wire field, removed in commit 5b), from its bound identity only:
 * "user" for an owner-bound identity and for a row whose name and pin do not resolve (private, fail closed), else
 * "default". The stored mode is never read.
 */
export function compatIdentityMode(stored: unknown, binding: unknown): SessionIdentityMode {
    const bound = identityRegistry().bindingOf(stored, binding);
    const entry = bound ? identityRegistry().get(bound.id) : null;
    return entry && !entry.ownerBound ? DEFAULT_IDENTITY_MODE : "user";
}

/**
 * The compatibility mode of a catalog SessionRow (wire field, removed in commit 5b). A catalog without the identity
 * schema reports neither field and holds only regular sessions: "default". Otherwise only an explicit "default"
 * projection (a resolved identity that is not owner-bound) is "default"; anything else, NULL included, is "user"
 * (private, fail closed).
 */
export function rowCompatIdentityMode(row: { identityMode?: unknown; identityId?: unknown } | null | undefined): SessionIdentityMode {
    if (row?.identityMode === undefined && row?.identityId === undefined) return DEFAULT_IDENTITY_MODE;
    return row.identityMode === DEFAULT_IDENTITY_MODE ? DEFAULT_IDENTITY_MODE : "user";
}

/**
 * The party of an act with no calling session: the registry default by its exact name and its own built-in pin (a
 * custom-provider default binds nothing, so such an act resolves to no identity and is refused).
 */
function sessionlessParty(): InteractionParty {
    const fallback = identityRegistry().defaultIdentity();
    return { identityMode: null, identityId: fallback.id, binding: fallback.providerKind === "custom" ? null : fallback.providerKind };
}

/** The registered identity of a stored session identity (its name and pin), or null when it does not resolve. */
export function boundSessionIdentity(stored: Pick<SessionIdentity, "identity" | "binding"> | null | undefined): RegisteredIdentity | null {
    if (!stored) return null;
    let name: unknown; let binding: unknown;
    try { name = stored.identity; binding = stored.binding; } catch { return null; }
    const bound = identityRegistry().bindingOf(name, binding);
    return bound ? identityRegistry().get(bound.id) : null;
}

/**
 * The stored provider binding key of a catalog row (CMS 0127), as resolveSessionIdentityId takes it: the key, null when
 * the row has none (refused for a named row), or undefined when the catalog did not report bindings at all. A getter
 * that throws reads as null (refused), never as undefined.
 */
export function storedIdentityBinding(stored: unknown): string | null | undefined {
    if (!stored || typeof stored !== "object") return null;
    try {
        if (!("binding" in stored)) return undefined;
        const value = (stored as { binding?: unknown }).binding;
        return typeof value === "string" ? value : null;
    } catch {
        return null;
    }
}

function principalOf(value: { provider?: string | null; subject?: string | null } | null | undefined): { provider: string; subject: string } | null {
    const provider = value?.provider;
    const subject = value?.subject;
    if (typeof provider !== "string" || typeof subject !== "string" || !provider.trim() || !subject.trim()) return null;
    return { provider, subject };
}

/** A party as the registry's interaction rule sees it; the principal is the owner binding of an owner-bound session. */
export function interactionPartyRef(party: InteractionParty | null | undefined, sessionId?: string | null): InteractionPartyRef {
    const id = party ? resolveSessionIdentityId(party.identityId, null, party.binding) : null;
    const ownerBound = id ? identityRegistry().get(id)?.ownerBound === true : false;
    return {
        identity: id,
        rootSessionId: party?.rootSessionId ?? null,
        principal: ownerBound ? principalOf(party?.identity) : null,
        sessionId: sessionId ?? null,
    };
}

/** The interaction decision between two stored parties for one kind (F2, F3, then the registered rule). */
export function interactionDecision(
    caller: InteractionParty | null | undefined,
    target: InteractionParty | null | undefined,
    kind: InteractionKind,
    settings?: Pick<UserSessionSettings, "interaction">,
): InteractionDecision {
    // `settings` is no longer read: the sealed registry's rule decides (kept so existing callers compile).
    void settings;
    return identityRegistry().interaction(interactionPartyRef(caller), interactionPartyRef(target), kind);
}

/** True when the interaction is allowed. */
export function interactionAllowed(
    caller: InteractionParty | null | undefined,
    target: InteractionParty | null | undefined,
    kind: InteractionKind,
    settings?: Pick<UserSessionSettings, "interaction">,
): boolean {
    return interactionDecision(caller, target, kind, settings).allow;
}

/** True when the stored identity of a session is owner-bound (today: an owner-bound session). */
export function sessionIsOwnerBound(identity: SessionIdentity | null | undefined): boolean {
    if (!identity) return false;
    // A row whose name and pin do not resolve is private and refused (fail closed), whatever its stored mode.
    const bound = boundSessionIdentity(identity);
    return bound ? bound.ownerBound === true : true;
}

/**
 * The compatibility mode of a stored row (wire field identityMode, removed in commit 5b), projected from its stored
 * provider pin: the owner-token broker pin (an owner-bound tree, which stores its owner pair) is "user", the ambient
 * pin "default". Any other or a missing pin is unknown (null). It is never stored, and nothing resolves through it alone:
 * every reader still resolves the stored name with its pin.
 */
export function storedIdentityMode(binding: unknown): SessionIdentityMode | null {
    return binding === "owner-token-broker" ? "user" : binding === "ambient" ? DEFAULT_IDENTITY_MODE : null;
}

/** A session's stored identity from its catalog row (identity, identity_binding, identity_provider, identity_subject,
 * root_session_id, incarnation). A row read without a known pin is unknown (null), and callers fail closed. */
export function sessionIdentityFromRow(row: any): SessionIdentity | null {
    const mode = row ? storedIdentityMode(row.identity_binding) : null;
    if (!mode) return null;
    return {
        mode,
        provider: mode === "user" ? (row.identity_provider ?? null) : null,
        subject: mode === "user" ? (row.identity_subject ?? null) : null,
        rootSessionId: row.root_session_id ?? row.session_id ?? null,
        incarnation: typeof row.incarnation === "string" && row.incarnation ? row.incarnation : null,
        identity: typeof row.identity === "string" && row.identity ? row.identity : null,
        binding: row.identity_binding,
    };
}

/**
 * Durable signals, signal endpoints and webhook bindings never reach an owner-bound session, whoever asks, its owner
 * included: a raised signal, a minted endpoint or a binding would let an outside caller wake that session or put data in
 * it without the owner's turn. A session whose stored identity is unknown or cannot be read is refused too (fail closed).
 * Null means the session accepts them. The caller checks first that the session exists, so not-found answers are unchanged.
 */
export function signalTargetRefusal(identity: SessionIdentity | null | undefined, sessionId: string, action: string): IdentitySessionError | null {
    if (identity && !sessionIsOwnerBound(identity)) return null;
    const why = identity ? "it is an identity session" : "its identity could not be established";
    return new IdentitySessionError(
        `${IDENTITY_SESSION_DENIED}: ${action} refused for session ${String(sessionId).slice(0, 8)}: ${why}. Signals and webhooks cannot target identity sessions; nothing was created, queued or woken.`,
        IDENTITY_SESSION_DENIED, 403);
}

/** signalTargetRefusal through a session catalog's identity lookup. A catalog without the lookup has no identity
 * sessions only when this process registers no owner-bound identity; otherwise, and when the lookup fails, it refuses. */
export async function assertSignalTarget(catalog: SessionIdentityCatalog | null | undefined, sessionId: string, action: string): Promise<void> {
    let lookup: SessionIdentityCatalog["getSessionIdentity"] | undefined;
    try { lookup = catalog?.getSessionIdentity; } catch { lookup = undefined; }
    if (typeof lookup !== "function") {
        if (!runAsMeRegistered()) return;
        throw signalTargetRefusal(null, sessionId, action)!;
    }
    let identity: SessionIdentity | null;
    try { identity = await lookup.call(catalog, sessionId); } catch { identity = null; }
    const refusal = signalTargetRefusal(identity, sessionId, action);
    if (refusal) throw refusal;
}

/**
 * The owner-token path rule (F3): both parties resolve to the same owner-bound identity, the same principal and the
 * same canonical root. Nothing that carries an owner's credential leaves that identity and tree.
 */
export function ownerTokenPathPermits(a: InteractionParty | null | undefined, b: InteractionParty | null | undefined): boolean {
    const left = interactionPartyRef(a);
    const right = interactionPartyRef(b);
    if (!left.identity || left.identity !== right.identity) return false;
    if (identityRegistry().get(left.identity)?.ownerBound !== true) return false;
    if (!left.principal || !right.principal || left.principal.provider !== right.principal.provider || left.principal.subject !== right.principal.subject) return false;
    return typeof left.rootSessionId === "string" && left.rootSessionId !== "" && left.rootSessionId === right.rootSessionId;
}

/** A catalog that can report session identities (optional on SessionCatalog for legacy doubles). */
export interface SessionIdentityCatalog {
    getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null>;
    getSessionIdentities?(sessionIds: string[], opts?: { includeDeleted?: boolean }): Promise<Map<string, SessionIdentity>>;
}

/**
 * Identities of the given sessions, deleted sessions included where the catalog can say so. A catalog with only
 * getSessionIdentity answers for live sessions; the callers below treat the rest as unknown.
 */
export async function lookupSessionIdentities(catalog: SessionIdentityCatalog, ids: string[]): Promise<Map<string, SessionIdentity>> {
    if (catalog.getSessionIdentities) return catalog.getSessionIdentities(ids, { includeDeleted: true });
    const identities = new Map<string, SessionIdentity>();
    for (const sid of ids) {
        const identity = await catalog.getSessionIdentity!(sid);
        if (identity) identities.set(sid, identity);
    }
    return identities;
}

/** Error code thrown when a catalog exists but cannot report session identities. */
export const IDENTITY_LOOKUP_UNAVAILABLE = "IDENTITY_LOOKUP_UNAVAILABLE";

/**
 * A turn's lineage read (its own row or a parent on the owner walk) that failed: not "no parent" and not a missing row.
 * The turn is refused before any effect. Only a transient read failure is retryable. The catalog's error text is never
 * part of the message.
 */
export function identityLineageLookupRefusal(sessionId: string, error: unknown): IdentitySessionError {
    return new IdentitySessionError(
        `Session ${sessionId}: its session lineage could not be read, so its identity cannot be established; the turn is refused. Nothing was run.`,
        IDENTITY_LOOKUP_UNAVAILABLE, 503, isTransientCmsError(error));
}

/** True when the catalog can report session identities. */
export function catalogHasIdentityLookup(catalog: SessionIdentityCatalog | null | undefined): boolean {
    return Boolean(catalog && (catalog.getSessionIdentities || catalog.getSessionIdentity));
}

function identityLookupUnavailable(): Error {
    return Object.assign(new Error("The session catalog cannot report session identities, so owner-bound facts cannot be kept private."), {
        code: IDENTITY_LOOKUP_UNAVAILABLE,
    });
}

/**
 * Drop the facts of owner-bound sessions from a cross-session read (crawler queue, operator reads): an owner-bound tree's
 * facts stay inside the tree, also after the session is deleted. Facts without a session pass. A session the catalog
 * does not know is treated as private and dropped. With no catalog there is no CMS and no owner-bound session can exist, so rows pass. A catalog without
 * identity lookup, or a failed lookup, throws, so the caller refuses instead of returning the rows (fail closed).
 */
export async function dropIdentitySessionFacts<T>(
    catalog: SessionIdentityCatalog | null | undefined,
    rows: readonly T[],
): Promise<T[]> {
    const sessionOf = (row: any): string | null => {
        if (typeof row?.sessionId === "string" && row.sessionId) return row.sessionId;
        if (typeof row?.session_id === "string" && row.session_id) return row.session_id;
        const scopeKey = typeof row?.scopeKey === "string" ? row.scopeKey : "";
        return scopeKey.startsWith("session:") ? scopeKey.split(":")[1] || null : null;
    };
    const ids = [...new Set(rows.map(sessionOf).filter((sid): sid is string => Boolean(sid)))];
    if (ids.length === 0 || !catalog) return [...rows];
    if (!catalogHasIdentityLookup(catalog)) throw identityLookupUnavailable();
    const identities = await lookupSessionIdentities(catalog, ids);
    return rows.filter((row) => {
        const sid = sessionOf(row);
        if (!sid) return true;
        // Only a session whose name and pin resolve to a shareable identity that is not owner-bound keeps its facts.
        const bound = boundSessionIdentity(identities.get(sid) ?? null);
        return bound !== null && !bound.ownerBound && bound.sharing !== "private";
    });
}

/** True when the principal is the identity owner of a user-mode session. */
export function principalMatchesIdentity(
    identity: SessionIdentity | null | undefined,
    principal: { provider?: string | null; subject?: string | null } | null | undefined,
): boolean {
    // Only a resolved owner-bound identity has an owner to match; an unresolved row matches nobody (fail closed).
    if (!identity || boundSessionIdentity(identity)?.ownerBound !== true) return false;
    const provider = String(principal?.provider ?? "").trim();
    const subject = String(principal?.subject ?? "").trim();
    if (!provider || !subject) return false;
    return identity.provider === provider && identity.subject === subject;
}

function treeRoot(identity: SessionIdentity, sessionId: string): string {
    return identity.rootSessionId || sessionId;
}

export function interactionParty(identity: SessionIdentity | null | undefined, sessionId: string): InteractionParty {
    if (!identity) return { identityMode: null };
    return {
        identityMode: identity.mode,
        identityId: identity.identity ?? null,
        binding: identity.binding ?? null,
        identity: { provider: identity.provider, subject: identity.subject },
        rootSessionId: treeRoot(identity, sessionId),
    };
}

/**
 * Who is acting: a session (its ID, or null for no session), or an `access` context on a direct SDK contact path (a
 * person the caller has authenticated as `owner`, and/or a session it acts from).
 */
export type SessionInteractionSource = string | null | undefined | { access: IdentityAccess | null | undefined };

export interface SessionInteractionOptions {
    /** Words for the refusal, e.g. "message_agent". */
    action?: string;
    /**
     * Fail closed: a catalog that cannot report identities, or a failed lookup, refuses. Without it (the agent tool
     * paths) such a catalog refuses nothing and a lookup error propagates. An `access` source always fails closed.
     */
    failClosed?: boolean;
    /** The Workflow bridge: the caller must have a known mode, and an owner-bound caller must name a known target. */
    workflow?: boolean;
    /** No longer read: the sealed registry's rule decides. Kept so existing callers compile. */
    settings?: Pick<UserSessionSettings, "interaction">;
    /** What the caller does to the target. Omitted: "control", which drives the target (fail closed). */
    kind?: InteractionKind;
    /**
     * An `access` person may also reach an owner-bound session its owner shared with them to write, when the identity
     * allows it. Only for what a write share permits (send, answer, steer, stop, cancel a queued message).
     */
    sharedWrite?: boolean;
}

/** The kinds that carry a message or input into another session (the cross-tree messaging rule applies to them). */
const SESSION_MESSAGE_KINDS: ReadonlySet<string> = new Set(["send", "request", "response", "input"]);

/**
 * The one check before a session (or a direct contact) reaches another session: message, message_agent, control,
 * inspect, or read its artifacts, canvas or facts. The decision is the identity registry's (identity-registry.ts):
 * F2 (both identities registered), F3 (only the owner drives an owner-bound tree), then the deployment's sealed pair
 * rule; with nothing registered, only default sessions exist and they may interact. A person
 * authenticated as the owner of an owner-bound session reaches it whatever the rule. A missing target is not refused (the
 * caller's not-found path applies), except on the Workflow bridge for an owner-bound caller. A message kind from a session
 * (send, request, response, input) first needs both sessions' identities to resolve: a target or caller session that
 * exists with a missing or unknown identity, a failed lookup or no lookup support refuses it. Throws IdentitySessionError.
 */
export async function checkSessionInteraction(
    catalog: SessionIdentityCatalog | null | undefined,
    source: SessionInteractionSource,
    targetSessionId: string,
    opts: SessionInteractionOptions = {},
): Promise<void> {
    const action = opts.action || "Access";
    const kind: InteractionKind = opts.kind ?? "control";
    const accessForm = typeof source === "object" && source !== null;
    const refuse = (message: string, code: string = IDENTITY_SESSION_DENIED): never => {
        throw new IdentitySessionError(message, code);
    };
    /** A party that exists but whose stored name and pin do not resolve: 503, as at turn start. */
    const unestablished = (message: string): never => {
        throw new IdentitySessionError(message, IDENTITY_LOOKUP_UNAVAILABLE, 503);
    };
    const sourceSessionId = accessForm
        ? (typeof (source as { access: IdentityAccess | null | undefined }).access?.sessionId === "string"
            ? (source as { access: IdentityAccess }).access.sessionId || null : null)
        : ((source as string | null | undefined) || null);
    // A message, request, reply or input from one session to another: both parties' identities must resolve before
    // any decision, enqueue or wake, whatever the pair rule allows. A caller with no session at all (the host or the
    // system) is not session-backed and keeps its own path below. With no catalog at all there is no store, so no
    // identity session exists (as in dropIdentitySessionFacts); a catalog without the lookup refuses.
    const sessionMessage = catalog != null && SESSION_MESSAGE_KINDS.has(kind) && sourceSessionId !== null && sourceSessionId !== targetSessionId;
    const failClosed = accessForm || opts.workflow === true || opts.failClosed === true || sessionMessage;
    let lookup: SessionIdentityCatalog["getSessionIdentity"] | undefined;
    try { lookup = catalog?.getSessionIdentity; } catch { lookup = undefined; }
    if (typeof lookup !== "function") {
        if (!failClosed) return;
        if (sessionMessage && !opts.workflow) {
            refuse(`${action} refused: the session catalog cannot report session identities, so neither party can be verified.`, IDENTITY_LOOKUP_UNAVAILABLE);
        }
        // A missing, broken or unusable lookup is not proof that the target is managed, whatever this process's identity
        // setting: the store may hold user sessions written by another process. Every built-in catalog has the lookup
        // (one without the identity columns reports every session as managed), so the main behaviour is kept there.
        if (opts.workflow) refuse(`${IDENTITY_SESSION_DENIED}: ${action} refused: the session catalog cannot report session identities. Nothing was read or changed.`);
        refuse(`${action} refused: the session catalog cannot report session identities.`, IDENTITY_TRANSPORT_INCOMPATIBLE);
    }
    const read = async (sessionId: string): Promise<SessionIdentity | null> => {
        if (!failClosed) return lookup!.call(catalog, sessionId);
        try {
            return await lookup!.call(catalog, sessionId);
        } catch {
            return refuse(opts.workflow
                ? `${IDENTITY_SESSION_DENIED}: ${action} refused: the session identity lookup failed. Nothing was read or changed.`
                : `${action} refused: the session identity lookup failed.`);
        }
    };
    const access = accessForm ? (source as { access: IdentityAccess | null | undefined }).access : null;
    const callerSessionId = sourceSessionId;
    // For a session message: an identity is established only when its stored binding resolves to a registered identity
    // (a legacy sentinel through its pin). A row the lookup does not report is a missing binding when the session exists;
    // a session that does not exist is left to the caller's not-found path. An existence check that cannot answer refuses.
    const unresolved = (identity: SessionIdentity | null): boolean => !identity || !resolveSessionIdentityId(identity.identity, null, identity.binding ?? null);
    const sessionExists = async (sessionId: string): Promise<boolean> => {
        // The catalog's own session read (SessionCatalog.getSession): any row means the session exists.
        let get: ((sessionId: string) => Promise<unknown>) | undefined;
        try { get = (catalog as { getSession?: (sessionId: string) => Promise<unknown> } | null | undefined)?.getSession; } catch { get = undefined; }
        if (typeof get !== "function") return true;
        try { return Boolean(await get.call(catalog, sessionId)); } catch { return true; }
    };

    if (opts.workflow) {
        const denied = (why: string): never => refuse(`${IDENTITY_SESSION_DENIED}: ${action} refused: ${why}. Nothing was read or changed.`);
        let caller: SessionIdentity | null = null;
        try { caller = callerSessionId ? await lookup!.call(catalog, callerSessionId) : null; } catch { caller = null; }
        const callerId = caller ? resolveSessionIdentityId(caller.identity, null, caller.binding ?? null) : null;
        if (!caller || !callerId) denied("this session's identity could not be established");
        const callerOwnerBound = sessionIsOwnerBound(caller);
        if (!targetSessionId) {
            if (!callerOwnerBound) return;
            denied("the Workflow is not known");
        }
        if (targetSessionId === callerSessionId) return;
        const target = await read(targetSessionId);
        if (sessionMessage && unresolved(target) && (target || await sessionExists(targetSessionId))) {
            denied("the Workflow's identity could not be established");
        }
        if (!target) {
            if (!callerOwnerBound) return;
            denied("the Workflow is not in this session tree");
        }
        if (!interactionAllowed(interactionParty(caller, callerSessionId!), interactionParty(target, targetSessionId), kind, opts.settings)) {
            denied("the Workflow is in another session tree");
        }
        return;
    }

    if (!targetSessionId) return;
    if (callerSessionId && callerSessionId === targetSessionId) return;
    const target = await read(targetSessionId);
    if (sessionMessage) {
        if (unresolved(target) && (target || await sessionExists(targetSessionId))) {
            refuse(`${action} refused: the identity of session ${targetSessionId} could not be established.`);
        }
        const sender = target ? await read(callerSessionId!) : null;
        if (target && unresolved(sender)) {
            refuse(`${action} refused: the identity of session ${callerSessionId} could not be established.`);
        }
    }
    if (!target) return;
    // A target whose stored name and pin do not resolve cannot be established: refused before any rule (fail closed).
    if (unresolved(target)) unestablished(`${action} refused: the identity of session ${targetSessionId} could not be established.`);
    if (accessForm && access?.owner && principalMatchesIdentity(target, access.owner)) return;
    const targetIsUser = sessionIsOwnerBound(target);
    if (accessForm && !callerSessionId) {
        if (!targetIsUser) return;
        if (opts.sharedWrite === true && access?.owner && await sharedToWrite(catalog, targetSessionId, access.owner)) return;
        refuse(`${action} refused: session ${targetSessionId} is an identity session; only its owner can reach it.`);
    }
    const caller = callerSessionId ? await read(callerSessionId) : null;
    // A calling session whose persisted identity (and so its tree root) cannot be read is not a sessionless caller: a
    // message from it is refused instead of passing as a sessionless default.
    if (callerSessionId && !caller && SESSION_MESSAGE_KINDS.has(kind)) {
        refuse(`${action} refused: the identity of session ${callerSessionId} could not be established.`);
    }
    // A calling session the catalog knows whose stored name and pin do not resolve: refused, never a sessionless default.
    if (caller && unresolved(caller)) unestablished(`${action} refused: the identity of session ${callerSessionId} could not be established.`);
    // No calling session (or, for a kind that is not a message, none the catalog knows) acts as a session of the default
    // identity, with no principal.
    const callerParty: InteractionParty = caller
        ? interactionParty(caller, callerSessionId!)
        : sessionlessParty();
    if (interactionAllowed(callerParty, interactionParty(target, targetSessionId), kind, opts.settings)) return;
    if (targetIsUser) {
        refuse(`${action} refused: session ${targetSessionId} is an identity session; only its owner can reach it.`);
    }
    refuse(`${action} refused: session ${callerSessionId} is an identity session; it cannot reach sessions outside its own tree.`);
}

/** Whether the catalog's access snapshot (its identity's sharing policy applied) lets this person write. False on any failure. */
async function sharedToWrite(catalog: SessionIdentityCatalog | null | undefined, sessionId: string,
    person: { provider?: string | null; subject?: string | null }): Promise<boolean> {
    const read = (catalog as { getSessionAccess?: (id: string, viewer: { provider: string; subject: string }) => Promise<{
        visibility?: string; viewerShareAccess?: string | null } | null> } | null | undefined)?.getSessionAccess;
    const provider = String(person.provider ?? "").trim();
    const subject = String(person.subject ?? "").trim();
    if (typeof read !== "function" || !provider || !subject) return false;
    try {
        const access = await read.call(catalog, sessionId, { provider, subject });
        return access?.viewerShareAccess === "write" || access?.visibility === "shared_write";
    } catch {
        return false;
    }
}

/**
 * Filter session rows for a caller session: a managed (or unknown) caller
 * sees no identity rows; a caller inside an identity tree sees only its own tree.
 * Whether rows of another tree are visible is the registry's interaction rule ("see").
 */
/**
 * The stored identity of a listed row (its name and owner binding), attached by the client under a symbol so it never
 * reaches a serialized view. filterIdentityVisibleSessions decides from it, never from the projected mode alone.
 */
export const SESSION_IDENTITY_ROW: unique symbol = Symbol("pilotswarm.sessionIdentityRow");
export interface SessionIdentityRow {
    identityId: string | null;
    /** The tree's provider pin (CMS 0127); resolved with identityId, never the mode. */
    binding?: string | null;
    identity: { provider: string; subject: string } | null;
}

export function filterIdentityVisibleSessions<T extends {
    sessionId: string; rootSessionId?: string | null; identityMode?: string | null; identityId?: string | null;
    identityBinding?: string | null; identity?: { provider?: string | null; subject?: string | null } | null;
}>(
    rows: T[],
    callerIdentity: SessionIdentity | null | undefined,
    settings?: Pick<UserSessionSettings, "interaction">,
): T[] {
    const caller: InteractionParty = callerIdentity
        ? interactionParty(callerIdentity, callerIdentity.rootSessionId || "")
        : sessionlessParty();
    const callerRoot = callerIdentity?.rootSessionId || null;
    return rows.filter((row) => {
        const root = row.rootSessionId || row.sessionId;
        // A tree has one binding (migration 0127 triggers): a row of the caller's own tree carries the caller's.
        const ownTree = callerIdentity && callerRoot && root === callerRoot;
        const stored = (row as { [SESSION_IDENTITY_ROW]?: SessionIdentityRow })[SESSION_IDENTITY_ROW];
        return interactionAllowed(caller, {
            identityMode: row.identityMode ?? null,
            identityId: stored ? stored.identityId : row.identityId ?? (ownTree ? callerIdentity!.identity ?? null : null),
            // The row's own pin; a row of the caller's tree shares the caller's (one binding per tree). No pin: unresolved.
            binding: stored ? stored.binding ?? null : row.identityBinding ?? (ownTree ? callerIdentity!.binding ?? null : null),
            // Without the stored binding, a row of another tree is still another principal's tree.
            identity: stored ? stored.identity : row.identity ?? (ownTree
                ? { provider: callerIdentity!.provider, subject: callerIdentity!.subject }
                : { provider: "@unlisted", subject: `@root:${root}` }),
            rootSessionId: root,
        }, "see", settings);
    });
}

/**
 * Principal-based (portal) check. Returns a refusal reason, or null when
 * allowed. Sharing is refused when the identity's policy is private. An owner-bound session is
 * its owner's here: a share is read from the access snapshot (applyIdentitySharing), not from this check.
 */
export function identityDenialFor(
    identity: SessionIdentity | null | undefined,
    principal: { provider?: string | null; subject?: string | null } | null | undefined,
    opts?: { isShareOrVisibility?: boolean },
): string | null {
    if (!identity) return null;
    const registered = boundSessionIdentity(identity);
    // A row whose name and pin do not resolve is private and owner-bound (fail closed): nobody shares or reaches it.
    const ownerBound = registered ? registered.ownerBound : true;
    if (opts?.isShareOrVisibility && (registered?.sharing ?? "private") === "private") return "Identity sessions cannot be shared.";
    if (!ownerBound) return null;
    if (principalMatchesIdentity(identity, principal)) return null;
    return "Session not found.";
}

/** A legacy row: no stored name, or a legacy sentinel ('@legacy-default', '@legacy-user', '@legacy-unbound-orphan'). */
export function isLegacyIdentityName(stored: string | null | undefined): boolean {
    return typeof stored !== "string" || !stored || stored.startsWith("@legacy-");
}

/**
 * The sharing policy of a stored identity (name and pin) under this process's sealed registry. A row that does not resolve is "private" (fail closed): it
 * keeps no share permissions. `mode` is accepted only so existing callers compile; it decides nothing.
 */
export function identitySharingFor(stored: string | null | undefined, mode: string | null | undefined, binding?: string | null): IdentitySharingLevel {
    const decision = sessionSharingFor(stored, mode, binding);
    return !decision?.allowed ? "private" : decision.access ?? "allowed";
}

/**
 * The one sharing decision of a stored session identity: the current policy of the exact identity its name and pin
 * resolve to (children store their root's). Private and read-only give the identity's registered reason. Null when
 * the identity cannot be established: never another identity's policy.
 */
export function sessionSharingFor(stored: string | null | undefined, mode: string | null | undefined, binding?: string | null): SessionSharing | null {
    const id = resolveSessionIdentityId(stored, mode, binding);
    const entry = id ? identityRegistry().get(id) : null;
    if (!entry) return null;
    if (entry.sharing === "private") return sharingDisabled(entry.sharingReason ?? LEGACY_PRIVATE_SHARING_REASON);
    const signIn = entry.ownerBound ? { usesOwnerSignIn: true as const } : {};
    if (entry.sharing === "read") {
        return Object.freeze({ allowed: true as const, access: "read" as const, reasonCode: SHARING_DISABLED_BY_IDENTITY_POLICY,
            reason: entry.sharingReason ?? READ_ONLY_SHARING_REASON, ...signIn });
    }
    return entry.ownerBound ? Object.freeze({ allowed: true as const, ...signIn }) : SHARING_ALLOWED;
}

/**
 * The refusal of a share, a shared visibility or a public link on a stored session identity, or null when its policy
 * permits the ordinary checks. A known private policy is the typed SharingDisabledError; an identity that cannot be
 * established where today's rules deny is IDENTITY_UNAVAILABLE (never a policy reason). A legacy default row that does
 * not resolve keeps its mode rule (allowed). `want`: "read" (the default) is any share; "write" is also refused by a
 * read-only identity; a public "link" is refused for every owner-bound identity.
 */
export function sharingRefusalFor(identity: SessionIdentity | null | undefined, want: "read" | "write" | "link" = "read"): IdentitySessionError | null {
    if (!identity) return null;
    const entry = boundSessionIdentity(identity);
    // A row whose name and pin do not resolve cannot be shared (IDENTITY_UNAVAILABLE 409), whatever its stored mode.
    if (!entry) return identityBindError(IDENTITY_UNAVAILABLE);
    const decision = sessionSharingFor(identity.identity, null, identity.binding ?? null)!;
    if (!decision.allowed) return new SharingDisabledError(entry.id, entry.label, decision);
    if (want === "write" && decision.access === "read") return new SharingDisabledError(entry.id, entry.label, sharingDisabled(decision.reason));
    if (want === "link" && entry.ownerBound) return new SharingDisabledError(entry.id, entry.label, sharingDisabled(OWNER_BOUND_LINK_REASON));
    return null;
}

/**
 * Apply the tree's identity sharing policy to a raw access snapshot. A private identity's grants and shared visibility
 * give nobody access: the viewer's share and the tree's visibility read as none. A read-only identity's write grants and
 * shared-write visibility count as read. Ownership is untouched.
 */
export function applyIdentitySharing<T extends { visibility: string; viewerShareAccess: "read" | "write" | null; sharing?: IdentitySharingLevel; sharingDecision?: SessionSharing; identityId?: string; identityLabel?: string }>(
    access: T,
    stored: string | null | undefined,
    mode: string | null | undefined,
    binding?: string | null,
): T {
    const sharing = identitySharingFor(stored, mode, binding);
    // The typed decision and the identity's display fields, for a viewer the access rules already let see the session.
    const decision = sessionSharingFor(stored, mode, binding);
    const entry = decision ? identityRegistry().get(resolveSessionIdentityId(stored, mode, binding)!) : null;
    const typed = decision && entry ? { sharingDecision: decision, identityId: entry.id, identityLabel: entry.label } : {};
    if (sharing === "allowed") return { ...access, sharing, ...typed };
    if (sharing === "read") {
        return { ...access, sharing, ...typed, visibility: access.visibility === "shared_write" ? "shared_read" : access.visibility,
            viewerShareAccess: access.viewerShareAccess ? "read" : null };
    }
    return { ...access, sharing, ...typed, visibility: "private", viewerShareAccess: null };
}

const TRIGGER_PREFIXES = ["IDENTITY_SESSION_DENIED:", "IDENTITY_SESSION_IMMUTABLE:", "IDENTITY_BINDING_REQUIRED:"];

/** True for an identity-session trigger RAISE (migration 0127) or an IdentitySessionError. */
export function isIdentitySessionRefusal(error: unknown): boolean {
    if (error instanceof IdentitySessionError) return true;
    const message = String((error as { message?: unknown } | null)?.message ?? "").trim();
    return TRIGGER_PREFIXES.some((prefix) => message.startsWith(prefix));
}

/** Re-throw an identity trigger RAISE as an IdentitySessionError (403); any other error unchanged. */
export function rethrowIdentityError(error: unknown): never {
    if (error instanceof IdentitySessionError) throw error;
    if (isIdentitySessionRefusal(error)) {
        throw new IdentitySessionError(String((error as { message?: unknown }).message ?? "").trim(), IDENTITY_SESSION_DENIED, 403);
    }
    throw error;
}

/** A transport or catalog that cannot enforce identity isolation. */
export const IDENTITY_TRANSPORT_INCOMPATIBLE = "IDENTITY_TRANSPORT_INCOMPATIBLE";

const OWNER_TOKEN_TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Internal: called only by attachIdentityToolDelegates for a statically registered tool that declares
 * `identityCredential: "user"`. Same name and parameters as in a regular session; in an identity tree the guard runs
 * it only through the worker's trusted user-token delegate and refuses it otherwise. It becomes delegated in the
 * identity tool policy; a name that already has another class (a platform, tree-local or stamp tool) never does.
 */
export function registerIdentityOwnerTokenTool(name: string): boolean {
    if (typeof name !== "string" || !OWNER_TOKEN_TOOL_NAME.test(name)) return false;
    return registerDelegatedTool(name);
}

/** Every tool that acts as the owner in an owner-bound session: the tools this worker registered with `identityCredential: "user"`. */
export function identityOwnerTokenToolNames(): string[] {
    return delegatedToolNames();
}

export function isIdentityOwnerTokenTool(name: unknown): boolean {
    return typeof name === "string" && !name.startsWith("custom:") && toolCredentialClass(name) === "delegated";
}

/** Delegates created by the worker's identity token path, with the binding each serves. A tool cannot supply its own. */
const trustedIdentityToolDelegates = new WeakMap<Function, string>();

/** Internal: called only by createIdentityUserDelegation. Not exported from the package index. */
export function trustIdentityToolDelegate(delegate: Function, delegation: string): void {
    trustedIdentityToolDelegates.set(delegate, delegation);
}

/** The binding a trusted delegate serves, or null when it is not trusted. */
export function trustedIdentityDelegateBinding(delegate: unknown): string | null {
    return typeof delegate === "function" ? trustedIdentityToolDelegates.get(delegate) ?? null : null;
}

/** The binding the worker's user-token delegate serves. */
const USER_FETCH_BINDING = "user-fetch-v1";

/** True when the tool declares that it acts as the user and the delegate is the worker's trusted user-token delegate. */
function trustedDelegateFor(tool: any, delegate: unknown): boolean {
    if (typeof delegate !== "function" || tool?.identityCredential !== "user") return false;
    return trustedIdentityToolDelegates.get(delegate) === USER_FETCH_BINDING;
}

/** Base-prompt sections that teach tools an owner-bound session does not have, or teach them with shared or stamp access. */
const IDENTITY_SESSION_ABSENT_SECTIONS = ["Visuals and the Canvas", "Facts Table", "Shared Knowledge Pipeline", "Workflows"];

/**
 * Which optional tool families an owner-bound session is offered. The prompt names only what is really there. This only
 * describes; it grants nothing: a missing field is described as not available, and the session manager passes facts,
 * canvasKv and canvasApps already resolved against the settings (identityTreeSettingFlags).
 */
export interface IdentitySessionOfferedTools {
    /** draw_canvas, update_canvas, read_canvas and show_canvas, display only, on this tree's own canvases. */
    canvas?: boolean;
    /** The Workflow tools, on this tree's own Workflows: scripts run sandboxed with no credentials (declared owner tools run host-side, with the session's Allow prompt), agents run as the user. */
    workflows?: boolean;
    /** Facts, graph and skill search (the identity declares facts "on"). */
    facts?: boolean;
    /** Page actions and session files on canvases (the identity declares canvasActions). */
    canvasActions?: boolean;
    /** canvas_kv (the identity declares canvasKv). */
    canvasKv?: boolean;
    /** publish_canvas_app and find_canvas_app (the identity declares canvasApps). */
    canvasApps?: boolean;
}

/** What an owner-bound session is told about its Workflows when they are offered. */
export const IDENTITY_SESSION_WORKFLOWS_NOTE = `## Workflows in this session

Workflows are available in this owner-bound session, with these limits:

- A Workflow you start runs inside this session tree. Unless the deployment allows interaction across trees, you cannot read, change or answer another tree's Workflows.
- Agent steps act as the signed-in user, with the same tool limits and approvals as this session. They never use the deployment's own credentials.
- Script steps run in a sandbox with no network and no credentials: neither the deployment's own nor a user token. Scripts can call tools that act as the user (TOOLS_ACTING_AS_USER), gated by the same Allow prompt and approval as an agent step's call. The call runs outside the sandbox, and the script gets only the result. Any other credential tool fails with IDENTITY_USER_AUTH_UNAVAILABLE.
- The deployment's step-kind policy can turn off script or agent steps in owner-bound sessions. A run that uses a step kind it turns off is refused, also after a restart.
- If the worker cannot sandbox a script, the run is refused with IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE. It never runs unsandboxed.`;

/** Stands in for the dropped sections, so the model neither offers nor promises a tool it does not have. */
export function identitySessionUnavailableNote(offered?: IdentitySessionOfferedTools | null): string {
    const missing = [...(offered?.canvas ? [] : ["Canvas"]), ...(offered?.workflows ? [] : ["Workflows"]), ...(offered?.facts ? [] : ["facts"])];
    const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}`;
    const single: Record<string, string> = { Canvas: "a Canvas", Workflows: "a Workflow", facts: "facts" };
    const plural = missing.length > 1 || missing[0] === "Workflows" || missing[0] === "facts";
    const parts: string[] = [];
    if (missing.length) {
        parts.push(`## Not available in this session

${list} ${plural ? "are" : "is"} not available in this owner-bound session. Do not offer, promise or plan to use ${plural ? "them" : "it"}. Show results as Markdown tables or text in your reply, and keep state in the conversation. If the user asks for ${missing.length === 1 ? single[missing[0]] : "one of them"}, say plainly that this session cannot use it, and that a regular session can.`);
    }
    if (offered?.workflows) {
        const names = identityOwnerTokenToolNames().map((n) => `\`${n}\``);
        parts.push(IDENTITY_SESSION_WORKFLOWS_NOTE.replace("TOOLS_ACTING_AS_USER", names.length ? names.join(", ") : "none on this worker"));
    }
    if (offered?.canvas) {
        // What the identity's declared canvas features leave off (canvasActions, canvasKv and canvasApps).
        const offNames = [...(offered.canvasActions ? [] : ["interactive canvases (responseContract)"]), ...(offered.canvasKv ? [] : ["canvas_kv"]),
            ...(offered.canvasApps ? [] : ["publishing", "the app catalog"])];
        const offList = offNames.length > 1 ? `${offNames.slice(0, -1).join(", ")} and ${offNames.at(-1)}` : offNames[0] ?? "";
        const off = offList ? ` ${offList === "canvas_kv" ? offList : `${offList[0].toUpperCase()}${offList.slice(1)}`} ${offList === "canvas_kv" ? "is" : "are"} not available.` : "";
        const on = [...(offered.canvasKv ? ["canvas_kv stores this canvas's shared state (every viewer of the canvas can change it)"] : []),
            ...(offered.canvasApps ? ["find_canvas_app finds published app templates and publish_canvas_app publishes a canvas to the whole deployment"] : [])];
        parts.push(`## Canvas in this session

draw_canvas, update_canvas, read_canvas and show_canvas show a ${offered.canvasActions ? "" : "display-only "}page on this session's own canvas or an ancestor's in this tree.${off}${on.map(t => ` ${t}.`).join("")} Only the signed-in user can see these canvases${offered.canvasApps ? ", unless one is published" : ""}.`);
    }
    return parts.join("\n\n");
}

/** The note when no optional family is offered. */
export const IDENTITY_SESSION_UNAVAILABLE_NOTE = identitySessionUnavailableNote();

/** The signed-in user an owner-bound session acts as, for display only (never a subject or object id). */
export interface IdentitySessionPrincipal {
    displayName?: string | null;
    email?: string | null;
}

/**
 * True when the tool authenticates as the session user in an owner-bound session: a delegated tool that declares
 * `identityCredential: "user"`. A tool's description cannot claim this; only its declaration.
 */
export function identityToolActsAsSessionUser(tool: { name?: string; identityCredential?: unknown } | null | undefined): boolean {
    return isIdentityOwnerTokenTool(tool?.name) && tool?.identityCredential === "user";
}

const CLUSTER_IDENTITY_WORDING = /\b(?:workload|managed|cluster)[\s-]+identit(?:y|ies)(?:'s)?/i;
const IDENTITY_TOOL_ACTS_AS_USER_LEAD = "In this owner-bound session this tool acts as the signed-in user, after the user approves.";
const AS_CLUSTER_IDENTITY = /\b(?:the\s+)?(?:[A-Z][\w-]*\s+)?(?:workload|managed|cluster)[\s-]+identit(?:y|ies)(?:'s)?/;

/**
 * A tool's description as declared in an owner-bound session. A tool whose binding acts as the session user names
 * the signed-in user in place of the identity it names in a regular session; any other sentence that names a
 * cluster, managed or workload identity is dropped. A regular session never calls this.
 */
export function identitySessionToolDescription(tool: { name?: string; description?: unknown; identityCredential?: unknown }): string {
    const text = typeof tool?.description === "string" ? tool.description : "";
    const actsAsUser = identityToolActsAsSessionUser(tool);
    if (!CLUSTER_IDENTITY_WORDING.test(text)) return text;
    let named = false;
    const lines = text.split("\n").map((line) => (line.match(/[^.!?]*[.!?]*\s*/g) ?? []).filter(Boolean).map((sentence) => {
        if (!CLUSTER_IDENTITY_WORDING.test(sentence)) return sentence;
        if (actsAsUser && !named) {
            // The first sentence that names an identity keeps its meaning, now as the signed-in user.
            const rewritten = sentence.replace(AS_CLUSTER_IDENTITY, "the signed-in user");
            if (!CLUSTER_IDENTITY_WORDING.test(rewritten)) {
                named = true;
                return rewritten;
            }
        }
        return "";
    }).join("").trimEnd());
    const body = lines.filter((line, i) => line.length > 0 || (i > 0 && lines[i - 1].length > 0)).join("\n").trim();
    if (!actsAsUser || named) return body;
    return [IDENTITY_TOOL_ACTS_AS_USER_LEAD, body].filter(Boolean).join(" ");
}

/** The declarations an owner-bound session sends to the model: descriptions per identitySessionToolDescription. */
export function identitySessionToolDeclarations<T extends { name: string; description?: unknown }>(tools: readonly T[]): T[] {
    return tools.map((tool) => {
        const description = identitySessionToolDescription(tool as any);
        return description === tool.description ? tool : { ...tool, description };
    });
}

function principalText(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/[#`<>]/g, "").replace(/\s+/g, " ").trim();
    if (!text) return null;
    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * The one platform notice in every owner-bound session (root and child). Auth only: it says who tools that
 * authenticate act as. It holds no guidance about tool inputs and names no provider; each tool documents
 * its own inputs.
 */
export function identitySessionActsAsNotice(principal: IdentitySessionPrincipal | null | undefined): string {
    const name = principalText(principal?.displayName);
    const email = principalText(principal?.email);
    const who = name && email && name !== email ? `${name} (${email})` : name ?? email ?? "the signed-in user";
    return `## Who this session acts as

The signed-in user for this owner-bound session is ${who}. When a tool needs to authenticate, it acts only as this user or does not make the call. It never uses the deployment's own credentials, such as a managed or workload identity, even if a tool description says otherwise. When approval is required, only this user can grant it in the portal. If the user declines, report that the call was not made and stop. If the approval request expires, offer to ask again.`;
}

/** An owner-bound session's base instructions: the sections for absent tools removed, one plain note in their place, and who the session acts as. */
export function identitySessionBasePrompt(text: string, principal?: IdentitySessionPrincipal | null, offered?: IdentitySessionOfferedTools | null): string {
    const kept: string[] = [];
    let skipping = false;
    for (const line of text.split("\n")) {
        const heading = /^## (.+?)\s*$/.exec(line);
        // The Workflows section stays when this session is offered its tree's Workflows; the note adds the limits.
        if (heading) skipping = IDENTITY_SESSION_ABSENT_SECTIONS.includes(heading[1]) && !(offered?.workflows && heading[1] === "Workflows")
            && !(offered?.facts && (heading[1] === "Facts Table" || heading[1] === "Shared Knowledge Pipeline"));
        else if (/^# /.test(line)) skipping = false;
        if (!skipping) kept.push(line);
    }
    return `${kept.join("\n").trimEnd()}\n\n${identitySessionUnavailableNote(offered)}\n\n${identitySessionActsAsNotice(principal)}`;
}

export function identityFactsDisabledError(toolName?: string | null): IdentitySessionError {
    const what = toolName ? `Tool ${String(toolName)} is` : "The fact store is";
    return new IdentitySessionError(
        `${IDENTITY_FACTS_DISABLED}: ${what} not available in an identity session: facts, graph and skill search are off.`,
        IDENTITY_FACTS_DISABLED,
    );
}

/** The tool result a facts-off tool returns in an identity session (no store is touched). */
export function identityFactsDisabledResult(toolName?: string | null): { error: string; code: string } {
    return { error: identityFactsDisabledError(toolName).message, code: IDENTITY_FACTS_DISABLED };
}

/** Keep each tool's name and schema, but make its handler return the IDENTITY_FACTS_DISABLED result. */
export function disableFactsToolHandlers<T extends { name: string; handler?: (...args: any[]) => any }>(tools: readonly T[]): T[] {
    return tools.map(tool => ({ ...tool, handler: async () => identityFactsDisabledResult(tool?.name) }));
}

/**
 * load_skill in an identity session: a static or published skill loads by name. A capability reference is
 * refused: a curated skill lives in the fact store (IDENTITY_FACTS_DISABLED); any other reference needs the
 * capability services, which identity sessions do not have (IDENTITY_SESSION_DENIED). Null means allowed.
 */
export function identityLoadSkillRefusal(name: unknown): IdentitySessionError | null {
    if (typeof name !== "string" || !name.startsWith("cap1.")) return null;
    let source = "";
    try {
        const parsed = JSON.parse(Buffer.from(name.slice(5), "base64url").toString());
        source = typeof parsed?.s === "string" ? parsed.s : "";
    } catch { /* an unreadable reference is refused below */ }
    if (source.startsWith("curated:")) return identityFactsDisabledError("load_skill");
    return new IdentitySessionError(
        `${IDENTITY_SESSION_DENIED}: load_skill in an identity session loads static and published skills by name only.`, IDENTITY_SESSION_DENIED);
}

/** A refusal returned as a tool result: the Copilot SDK hides thrown messages, a failure result reaches the model and chat. */
export interface IdentityToolRefusal {
    resultType: "failure";
    textResultForLlm: string;
    error: string;
    code: string;
}

function safeToolName(name: unknown): string {
    return String(name ?? "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80) || "unknown";
}

/** Build a coded refusal. The text is fixed wording plus the tool name only: no argument, token or key is ever echoed. */
export function identityToolRefusal(code: string, message: string): IdentityToolRefusal {
    const body = message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message;
    return { resultType: "failure", textResultForLlm: `${code}: ${body}`, error: body, code };
}

/**
 * The host's check at the send boundary of a Workflow script step's owner-token call. The trusted fetch
 * runs it after the token's dispatch check and immediately before it sends: a stopped caller (signal) sends nothing.
 * `state` is set by the fetch: "dispatched" once the request may have reached the service, "answered" once it answered.
 * Consent is the session's Allow prompt, asked by the token broker exactly as for an agent step.
 */
export interface IdentitySendGate {
    signal?: AbortSignal;
    state?: "dispatched" | "answered";
}

/** Marks a tool that openIdentityOwnerTokenTool refused because no trusted delegate exists. That refusal never reaches
 * the delegate's audit writer, so a caller that audits records it. */
export const IDENTITY_UNDELEGATED_TOOL = Symbol.for("pilotswarm.identity.undelegatedTool");

/**
 * The one entry point to an owner-token tool. Agent steps reach it through
 * guardIdentitySessionToolHandlers; Workflow script steps reach it through workflow/identity-script-tools.ts. Nothing else
 * calls a trusted delegate. The tool acts as the owner only through the worker's trusted delegate, never with its own
 * (stamp) credential; without one it answers IDENTITY_SESSION_DENIED. Every caller gets the same token request, so a
 * script step's call asks the owner with the same Allow prompt as an agent step's call.
 */
export function openIdentityOwnerTokenTool<T extends { name: string; handler?: (...args: any[]) => any }>(
    tool: T, durableSessionId: string | undefined,
    opts?: { sendGate?: IdentitySendGate; workflow?: { runId: string; nodeExecutionId: string; step: number } },
): T {
    const name = safeToolName(tool?.name);
    const delegate = (tool as any)?.identityDelegate;
    if (isIdentityOwnerTokenTool(tool?.name) && trustedDelegateFor(tool, delegate) && typeof tool.handler === "function") {
        const handler = opts?.sendGate || opts?.workflow
            ? delegate(tool.handler, durableSessionId, {
                ...(opts.sendGate ? { sendGate: opts.sendGate } : {}),
                ...(opts.workflow ? { workflow: opts.workflow } : {}),
            })
            : delegate(tool.handler, durableSessionId);
        return { ...tool, handler };
    }
    const refusal = identityToolRefusal(IDENTITY_SESSION_DENIED,
        `Tool ${name} cannot use your sign-in on this worker: user tokens are not configured, and an owner-bound session never uses the deployment's own credentials. `
        + "Next: ask an administrator to turn on user tokens, or use a regular session (it uses the deployment's own credentials, not your sign-in).");
    return { ...tool, handler: async () => ({ ...refusal }), [IDENTITY_UNDELEGATED_TOOL]: true };
}

/**
 * An owner-bound session config's three setting flags (identityTreeFacts, identityTreeCanvasKv, identityTreeCanvasApps). An
 * explicit true allows; a missing one is off (identitySettingFlag).
 */
export function identityTreeSettingFlags(config?: { identityTreeFacts?: boolean; identityTreeCanvasKv?: boolean; identityTreeCanvasApps?: boolean } | null):
    { facts: boolean; canvasKv: boolean; canvasApps: boolean } {
    const given = { facts: config?.identityTreeFacts, canvasKv: config?.identityTreeCanvasKv, canvasApps: config?.identityTreeCanvasApps };
    return { facts: identitySettingFlag(given, "facts"), canvasKv: identitySettingFlag(given, "canvasKv"), canvasApps: identitySettingFlag(given, "canvasApps") };
}

/**
 * Execution-time guard for an identity session's tool handlers (root, child or Workflow agent in the tree). Every
 * declared tool is kept so a call never falls through to another dispatcher; identityToolRoute decides how its call
 * runs: its own handler (tree-local, or a setting tool whose setting is on), the owner-token entry point (delegated), or a
 * coded refusal returned as a tool result (denied, stamp, or a tree setting that is off). The guard is the only place an identity session changes a handler.
 */
export function guardIdentitySessionToolHandlers<T extends { name: string; handler?: (...args: any[]) => any }>(
    tools: readonly T[],
    opts?: {
        durableSessionId?: string; treeCanvasEnabled?: boolean; treeWorkflowsEnabled?: boolean;
        /** The identity's declared features (facts, canvasKv, canvasApps). Absent: off. */
        treeFactsEnabled?: boolean; treeCanvasKvEnabled?: boolean; treeCanvasAppsEnabled?: boolean;
        /** 3a-2: the session's trusted caller identity (null: unresolved, every tool refused). */
        callerIdentityId?: string | null;
    },
    context: Exclude<IdentityToolPolicyContext, "script-step"> = "root",
): T[] {
    const settings = identityTreeSettingFlags({
        identityTreeFacts: opts?.treeFactsEnabled, identityTreeCanvasKv: opts?.treeCanvasKvEnabled, identityTreeCanvasApps: opts?.treeCanvasAppsEnabled,
    });
    const flags = {
        ...settings, canvas: opts?.treeCanvasEnabled === true,
        workflows: opts?.treeWorkflowsEnabled === true, delegatedApp: true,
    };
    // Every handler runs in the identity-tree scope: a stamp credential source throws there (all-or-nothing identity).
    const inTree = <U extends { handler?: (...args: any[]) => any }>(tool: U): U => typeof tool.handler !== "function" ? tool
        : { ...tool, handler: (...args: any[]) => runInIdentityTree(opts?.durableSessionId, () => tool.handler!(...args)) };
    return tools.map(tool => {
        // The facts group follows the facts setting: off, the IDENTITY_FACTS_DISABLED result; on, the route decides.
        if (!flags.facts && isIdentityFactsOffTool(tool.name)) {
            const refusal = identityToolRefusal(IDENTITY_FACTS_DISABLED, identityFactsDisabledError(tool.name).message);
            return { ...tool, handler: async () => ({ ...refusal }) };
        }
        const route = identityToolRoute(tool?.name, context, flags, opts?.callerIdentityId);
        // use_package runs in the tree like any tree-local tool: the session manager decides each named tool by the
        // manifest rule for the caller (ASME-ATTACH) and each MCP server by its owner-bound admission.
        if (route === "run") return inTree(tool);
        if (route === "delegated") return inTree(openIdentityOwnerTokenTool(tool, opts?.durableSessionId));
        const refused = identityRouteRefusal(tool?.name, route)!;
        const refusal = identityToolRefusal(refused.code, refused.message);
        return { ...tool, handler: async () => ({ ...refusal }) };
    });
}

/**
 * Trusted authorization context for the direct SDK contact paths
 * (PilotSwarmManagementClient). Sender attribution is not authorization: a
 * caller that wants to reach an identity session must pass this explicitly,
 * after it has authenticated the owner (`owner`) or established that it acts
 * from a session of the same tree (`sessionId`).
 */
export interface IdentityAccess {
    owner?: { provider?: string | null; subject?: string | null } | null;
    sessionId?: string | null;
}

/** An owner-bound session with a tool sandbox: a sandbox runs as the identity its provider gives it, never as the owner. */
export const OWNER_BOUND_SANDBOX_REFUSED = "IDENTITY_SANDBOX_NOT_SUPPORTED";
export const OWNER_BOUND_SANDBOX_REFUSED_MESSAGE = `${OWNER_BOUND_SANDBOX_REFUSED}: a session that runs as its owner cannot use a tool sandbox yet. `
    + "A sandbox runs with its own identity, not with the owner's sign-in. Choose Worker, or another identity.";
export function ownerBoundSandboxRefusal(): IdentitySessionError {
    return new IdentitySessionError(OWNER_BOUND_SANDBOX_REFUSED_MESSAGE, OWNER_BOUND_SANDBOX_REFUSED, 400);
}

/** The error code when a Workflow agent step's persisted row is not the step its owner-bound Workflow expects. */
export const IDENTITY_STEP_MISMATCH = "IDENTITY_STEP_MISMATCH";

/**
 * The worker's Workflow agent host sets this key on a createSession config for an agent step's session. It is
 * a symbol, so no JSON request body (portal, web API) can carry it. It only replaces the identityAccess check when the
 * parent is a live owner-bound Workflow session bound to the config's owner; the created row is then verified (parent, mode,
 * identity, root) before the session is used. Every other parent is checked as before.
 */
export const WORKFLOW_STEP_PARENT: unique symbol = Symbol("pilotswarm.workflowStepParent");

/** The verified owner-bound Workflow parent of an agent step: the identity and root the created step must carry. */
export interface WorkflowStepParent { provider: string; subject: string; rootSessionId: string }

/**
 * Whether `parentSessionId` may take an agent step for `owner` without identityAccess. Null for a managed
 * parent (the ordinary check then applies, unchanged). For an owner-bound parent: it must be a live Workflow session bound to
 * exactly `owner`, else refused. A failed or unknown lookup is refused (fail closed).
 */
export async function authorizeWorkflowStepParent(
    catalog: (SessionIdentityCatalog & { getSession(sessionId: string): Promise<{ deletedAt?: Date | null; sessionKind?: string | null } | null> }) | null | undefined,
    parentSessionId: string,
    owner: { provider?: string | null; subject?: string | null } | null | undefined,
): Promise<WorkflowStepParent | null> {
    if (!catalog || typeof catalog.getSessionIdentity !== "function") {
        throw new IdentitySessionError("Spawn under refused: the session catalog cannot report session identities.", IDENTITY_TRANSPORT_INCOMPATIBLE);
    }
    let identity: SessionIdentity | null;
    let row: { deletedAt?: Date | null; sessionKind?: string | null } | null;
    try {
        [identity, row] = await Promise.all([catalog.getSessionIdentity(parentSessionId), catalog.getSession(parentSessionId)]);
    } catch {
        throw new IdentitySessionError("Spawn under refused: the session identity lookup failed.");
    }
    if (!identity) throw new IdentitySessionError(`Spawn under refused: session ${parentSessionId} has no known identity mode.`);
    const bound = boundSessionIdentity(identity);
    if (!bound) {
        throw new IdentitySessionError(`Spawn under refused: the identity of session ${parentSessionId} could not be established.`,
            IDENTITY_LOOKUP_UNAVAILABLE, 503);
    }
    if (!bound.ownerBound) return null;
    if (!row || row.deletedAt || row.sessionKind !== "workflow" || !principalMatchesIdentity(identity, owner)
        || String(owner?.provider ?? "") !== identity.provider || String(owner?.subject ?? "") !== identity.subject) {
        throw new IdentitySessionError(
            `Spawn under refused: session ${parentSessionId} is not a live Workflow of this owner's identity session.`);
    }
    return { provider: identity.provider as string, subject: identity.subject as string, rootSessionId: treeRoot(identity, parentSessionId) };
}

/**
 * The created agent step, as stored, must be the step its Workflow expects: a child of that Workflow, owner-bound identities,
 * bound to the same identity, in the same tree. Otherwise IDENTITY_STEP_MISMATCH, before the session is used or enqueued.
 */
export async function assertWorkflowStepRow(
    catalog: SessionIdentityCatalog & { getSession(sessionId: string): Promise<{ parentSessionId?: string | null } | null> },
    sessionId: string,
    parentSessionId: string,
    expected: WorkflowStepParent,
): Promise<void> {
    let identity: SessionIdentity | null = null;
    let row: { parentSessionId?: string | null } | null = null;
    try {
        [identity, row] = await Promise.all([catalog.getSessionIdentity!(sessionId), catalog.getSession(sessionId)]);
    } catch {
        identity = null;
    }
    if (!row || row.parentSessionId !== parentSessionId || !identity || boundSessionIdentity(identity)?.ownerBound !== true
        || identity.provider !== expected.provider || identity.subject !== expected.subject
        || treeRoot(identity, sessionId) !== expected.rootSessionId) {
        throw new IdentitySessionError(
            `Spawn under refused: session ${sessionId} is not an agent step of Workflow ${parentSessionId} in its identity tree.`,
            IDENTITY_STEP_MISMATCH, 403);
    }
}

/** Transaction-local request the 0127 triggers read (fields joined by chr(31)). */
export const IDENTITY_REQUEST_GUC = "pilotswarm.identity_request";

/** The owner pair of one new owner-bound root: 'owner' chr(31) provider chr(31) subject chr(31) session id. */
export function identityRequestValue(provider: string, subject: string, sessionId: string): string {
    return ["owner", provider, subject, sessionId].join("\x1f");
}
