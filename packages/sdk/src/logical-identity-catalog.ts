/**
 * Requirement 16: the read-only logical identity catalog of a session (list_logical_identities).
 *
 * { selectable, current }: `selectable` is the session owner's picker choices, in the picker's order, as
 * [name, description] tuples: the sealed registry's listBindable for the owner, in the owner's picker context, on every
 * call (no cache), without the rows the picker shows disabled. `current` is the session's bound identity, from persisted
 * session state, and is reported even when the owner can no longer select it (it is then not in `selectable`).
 *
 * Only logical names and public descriptions leave this module: never a provider, a principal, policy data or an error
 * a policy threw. A missing owner, an unresolved binding, an unknown picker context and a policy failure each refuse
 * with a fixed code; nothing falls back to the default identity. Nothing here asks for a credential or writes anything.
 */
import { discoveryContext, identityRegistry, type IdentityBindContext, type RootBindRecord, type SealedIdentityRegistry, IDENTITY_BIND_CHECK_UNAVAILABLE } from "./identity-registry.js";

export const LOGICAL_IDENTITY_OWNER_UNKNOWN = "LOGICAL_IDENTITY_OWNER_UNKNOWN";
export const LOGICAL_IDENTITY_BINDING_UNRESOLVED = "LOGICAL_IDENTITY_BINDING_UNRESOLVED";
export const LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE = "LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE";
export { IDENTITY_BIND_CHECK_UNAVAILABLE };

const MESSAGES: Readonly<Record<string, string>> = Object.freeze({
    [LOGICAL_IDENTITY_OWNER_UNKNOWN]: "The session owner could not be established; nothing was listed.",
    [LOGICAL_IDENTITY_BINDING_UNRESOLVED]: "The session's identity could not be resolved; nothing was listed.",
    [LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE]: "The owner's identity choices could not be established for this session; nothing was listed.",
    [IDENTITY_BIND_CHECK_UNAVAILABLE]: "The identity choices could not be checked right now; nothing was listed.",
});

/** A refusal of the catalog: a fixed code and text, nothing else. */
export class LogicalIdentityCatalogError extends Error {
    readonly code: string;
    constructor(code: string) {
        super(`${code}: ${MESSAGES[code] ?? MESSAGES[LOGICAL_IDENTITY_BINDING_UNRESOLVED]}`);
        this.name = "LogicalIdentityCatalogError";
        this.code = code;
    }
}

export type LogicalIdentityTuple = [name: string, description: string];
export interface LogicalIdentityCatalog {
    selectable: LogicalIdentityTuple[];
    current: LogicalIdentityTuple;
}

/** The tree root's stored record (migration 0120): the catalog lists in discoveryContext(surface, personSignedIn). */
export type LogicalIdentityPickerContext = RootBindRecord;

const PICKER_SURFACES: ReadonlySet<string> = new Set(["portal", "rest", "rpc", "mcp", "sdk", "worker"]);

/**
 * The stored form of a tree's picker context (migration 0120, REQ16): exactly { surface, personSignedIn }, from a create
 * boundary's verified context (rootBindRecord). A person only on the portal, the one surface that verifies one. null
 * for anything else (another key, a missing or non-boolean personSignedIn, an unknown surface), which fails closed.
 */
export function storedPickerContext(value: unknown): RootBindRecord | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 2 || !keys.includes("surface") || !keys.includes("personSignedIn")) return null;
    const { surface, personSignedIn } = value as { surface?: unknown; personSignedIn?: unknown };
    if (typeof surface !== "string" || !PICKER_SURFACES.has(surface) || typeof personSignedIn !== "boolean") return null;
    if (personSignedIn && surface !== "portal") return null;
    return { surface: surface as IdentityBindContext["surface"], personSignedIn };
}

export interface LogicalIdentityCatalogInput {
    /** The session owner, from persisted session state; never the viewer, the triggering user or the tool executor. */
    readonly owner: { readonly provider?: unknown; readonly subject?: unknown } | null | undefined;
    /** The session's bound identity id, from persisted session state. */
    readonly currentIdentityId: string | null | undefined;
    /** The tree root's stored record (storedPickerContext); null when it cannot be established. */
    readonly pickerContext: LogicalIdentityPickerContext | null | undefined;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

function tuple(identity: { id: string; label: string; description?: string }): LogicalIdentityTuple {
    return [String(identity.id), String(identity.description ?? identity.label)];
}

/** The catalog for one call. Throws LogicalIdentityCatalogError; never a partial list. */
export function listLogicalIdentities(input: LogicalIdentityCatalogInput, registry?: SealedIdentityRegistry): LogicalIdentityCatalog {
    const provider = text(input?.owner?.provider);
    const subject = text(input?.owner?.subject);
    if (!provider || !subject) throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_OWNER_UNKNOWN);
    let sealed: SealedIdentityRegistry;
    try { sealed = registry ?? identityRegistry(); } catch { throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_BINDING_UNRESOLVED); }
    const current = typeof input?.currentIdentityId === "string" ? sealed.get(input.currentIdentityId) : null;
    if (!current) throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_BINDING_UNRESOLVED);
    const picker = storedPickerContext(input?.pickerContext);
    if (!picker) throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE);
    let rows: ReturnType<SealedIdentityRegistry["listBindable"]>["identities"];
    try {
        rows = sealed.listBindable({ provider, subject }, discoveryContext(picker.surface, picker.personSignedIn)).identities;
    } catch {
        throw new LogicalIdentityCatalogError(IDENTITY_BIND_CHECK_UNAVAILABLE);
    }
    const selectable: LogicalIdentityTuple[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
        // The picker shows these disabled: they are not a choice.
        if ((row as { available?: boolean }).available === false || seen.has(row.id)) continue;
        seen.add(row.id);
        selectable.push(tuple(row));
    }
    return { selectable, current: tuple(current) };
}
