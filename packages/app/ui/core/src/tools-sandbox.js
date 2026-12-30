/**
 * Shared provider-neutral UI helpers for ToolsSandbox selection, refusal
 * display, pre-join shared disclosure, person attribution, and declarative
 * host AdminContribution table/form data extraction.
 */

/** The feature flag "Tool sandboxes": each person turns it on for their own new sessions. */
export const TOOLS_SANDBOX_FEATURE = "sessions.tools_sandbox";

export const TOOLS_SANDBOX_REFUSAL_CODES = Object.freeze(
    "FEATURE_DISABLED PROFILE_UNAVAILABLE NAME_IN_USE IDEMPOTENCY_CONFLICT VERSION_CONFLICT SANDBOX_IN_USE SANDBOX_DELETED SANDBOX_DETACHED SANDBOX_NO_MEMBER SANDBOX_BUSY SANDBOX_BINDING_MISSING ALLOCATION_LOST CATALOG_MISMATCH CALL_CONFLICT CALL_OUTCOME_UNKNOWN START_CHANGED STALE_EPOCH OUTPUT_EXPIRED RELEASE_UNCONFIRMED PROVIDER_UNAVAILABLE WORKSPACE_UNSUPPORTED WORKSPACE_NOT_FOUND WORKSPACE_FORBIDDEN WORKSPACE_MISMATCH WORKSPACE_BUSY WORKSPACE_UNAVAILABLE".split(" "),
);

const TOOLS_SANDBOX_REFUSAL_CODE_SET = new Set(TOOLS_SANDBOX_REFUSAL_CODES);

export function isToolsSandboxRefusalCode(code) {
    return typeof code === "string" && TOOLS_SANDBOX_REFUSAL_CODE_SET.has(code.trim());
}

export const SHARED_SANDBOX_UNCOMMITTED_NOTICE =
    "Joining shares the checkout, running processes, and uncommitted changes.";

export function formatToolsSandboxDirectory(dir) {
    if (!dir || typeof dir !== "object") return null;
    const folder = typeof dir.folder === "string" ? dir.folder.trim() : "";
    if (!folder) return null;
    const rel = typeof dir.relativePath === "string" ? dir.relativePath.trim().replace(/^\/+|\/+$/g, "") : "";
    return rel ? `${folder}/${rel}` : folder;
}

export function formatToolsSandboxWorkspace(workspace) {
    if (!workspace || typeof workspace !== "object") return { checkoutLabel: null, folders: [] };
    const folders = (Array.isArray(workspace.folders) ? workspace.folders : [])
        .filter((f) => f && typeof f === "object" && typeof f.name === "string" && f.name.trim())
        .map((f) => ({
            name: f.name.trim(),
            readOnly: f.readOnly === true,
            required: f.required !== false,
            hasCheckout: Boolean(f.checkoutRef),
            accessLabel: f.readOnly !== true ? "read-write" : f.writableSubfolder ? `read-only, except ${f.writableSubfolder}` : "read-only",
        }));
    const primary = folders.find((f) => f.hasCheckout) || folders.find((f) => !f.readOnly) || folders[0];
    return { checkoutLabel: formatToolsSandboxDirectory(workspace.workingDirectory) || primary?.name || null, folders };
}

export function formatToolsSandboxRefusal(error) {
    if (!error || typeof error === "string") {
        const message = typeof error === "string" && error ? error : "The request was refused.";
        return { code: null, message, retryable: false, retryAfterMs: null, details: null, retryHint: null, summary: message };
    }
    const src = error.error && typeof error.error === "object" ? error.error : error;
    const code = typeof error.code === "string" ? error.code.trim() : (typeof src.code === "string" ? src.code.trim() : null);
    const message = (typeof error.message === "string" && error.message.trim())
        || (typeof src.message === "string" && src.message.trim())
        || "The request was refused.";
    const retryable = typeof error.retryable === "boolean" ? error.retryable : (typeof src.retryable === "boolean" ? src.retryable : false);
    const rawRetry = Number.isFinite(error.retryAfterMs) ? Number(error.retryAfterMs) : (Number.isFinite(src.retryAfterMs) ? Number(src.retryAfterMs) : null);
    const retryAfterMs = rawRetry != null && rawRetry >= 0 ? rawRetry : null;
    const details = error.details !== undefined ? error.details : (src.details !== undefined ? src.details : null);
    const retryHint = retryable
        ? (retryAfterMs > 0 ? `Retry after ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s.` : "You can retry this operation.")
        : null;
    return {
        code, message, retryable, retryAfterMs, details, retryHint,
        summary: `${code ? `${code}: ` : ""}${message}${retryHint ? ` (${retryHint})` : ""}`,
    };
}

/**
 * Format server person attribution (`{ by: "a person", name?: string }`).
 * Never reads or emits email, subject, or provider fields.
 */
export function formatToolsSandboxPerson(person) {
    const by = typeof person?.by === "string" && person.by.trim() ? person.by.trim() : "a person";
    const name = typeof person?.name === "string" ? person.name.trim() : "";
    return name ? `${by} · ${name}` : by;
}

export function formatToolsSandboxSelection(selection, catalog = {}) {
    if (!selection || selection.kind === "null") return "Worker";
    if (selection.kind === "dedicated") {
        const match = (catalog.profiles || []).find((p) => p?.profileId === selection.profileId);
        return `Dedicated · ${match?.label || selection.profileId}`;
    }
    if (selection.kind === "shared") {
        const match = (catalog.sandboxes || []).find((s) => s?.sandboxId === selection.sandboxId);
        return `Shared · ${match?.name || selection.sandboxId}`;
    }
    return "Worker";
}

export function toolsSandboxSelectionsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.kind !== b.kind) return false;
    return a.kind === "null"
        || (a.kind === "dedicated" && a.profileId === b.profileId)
        || (a.kind === "shared" && a.sandboxId === b.sandboxId);
}

export function buildSharedSandboxPreJoinSummary(sandbox, detail = null, titles = {}) {
    if (!detail || typeof detail !== "object") return null;
    const ws = formatToolsSandboxWorkspace(detail.workspace);
    const rawMembers = Array.isArray(detail.members) ? detail.members : [];
    const active = rawMembers.filter((m) => m?.membershipState === "active");
    const activeCallCount = rawMembers.reduce((sum, m) => sum + (Number(m?.activeCallCount) || 0), 0);
    const hasWriterLease = rawMembers.some((m) => Boolean(m?.hasWriterLease));
    return {
        loaded: true,
        sandboxId: detail.sandboxId || sandbox?.sandboxId || "",
        name: detail.name || sandbox?.name || detail.sandboxId || sandbox?.sandboxId || "",
        checkout: ws.checkoutLabel || "No workspace",
        folders: ws.folders,
        activeMembers: active.length,
        members: active.map((m) => {
            const sid = String(m.sessionId || "");
            return { sessionId: sid, title: titles?.[sid] || sid.slice(0, 8), activeCallCount: Number(m.activeCallCount) || 0, hasWriterLease: Boolean(m.hasWriterLease) };
        }),
        boundSessionIds: Array.isArray(detail.boundSessionIds) ? detail.boundSessionIds : active.map((m) => m.sessionId),
        activeCallCount,
        hasWriterLease,
        hasActiveProcesses: activeCallCount > 0 || hasWriterLease,
        supportsBackground: Boolean(detail.profile?.supportsBackground),
        state: detail.state || sandbox?.state || "stopped",
        uncommittedChangesNotice: SHARED_SANDBOX_UNCOMMITTED_NOTICE,
    };
}

// ── The tab "Sandbox" of the create-session dialog (modal.sandbox) ──

const WORKER_CHOICE = Object.freeze({
    id: "worker", kind: "null", selection: Object.freeze({ kind: "null" }), label: "Worker", summary: "No isolation", group: "No sandbox", unavailable: null,
});
/** The Worker has no provider, so its texts are PilotSwarm's. */
const WORKER_TEXTS = Object.freeze({
    whenToChoose: "For questions, chats and quick work. It starts at once.",
    whatToExpect: Object.freeze([
        "Commands have the programs and the access of the Worker.",
        "Nothing separates them from the Worker. Do not run code that you do not trust.",
        "If the Worker restarts, running commands end.",
    ]),
});
const LIFE = Object.freeze({
    null: "Commands run on the Worker itself.",
    dedicated: "Only this session uses it. It ends with the session.",
    shared: "Several of your sessions use it together. It stays until you delete it.",
});

function sandboxChoices(profiles, sandboxes) {
    const profileOf = (id) => profiles.find((profile) => profile.profileId === id) ?? null;
    return [
        WORKER_CHOICE,
        ...profiles.filter((profile) => profile?.modes?.includes("dedicated")).map((profile) => ({
            id: `dedicated:${profile.profileId}`, kind: "dedicated", selection: { kind: "dedicated", profileId: profile.profileId },
            label: profile.label || profile.profileId, summary: profile.accessSummary || "", group: "For this session only", profile,
            unavailable: profile.unavailableReason || (profile.available === false ? "This profile is not available now." : null),
        })),
        ...sandboxes.filter((sandbox) => sandbox && !["deleted", "deleting"].includes(sandbox.state)).map((sandbox) => {
            const count = Number(sandbox.boundSessionCount) || 0;
            const profile = profileOf(sandbox.profileId);
            return {
                id: `shared:${sandbox.sandboxId}`, kind: "shared", selection: { kind: "shared", sandboxId: sandbox.sandboxId }, sandboxId: sandbox.sandboxId,
                label: sandbox.name || sandbox.sandboxId, summary: `${profile?.label || sandbox.profileId}, ${count} ${count === 1 ? "session" : "sessions"}`,
                group: "Your shared sandboxes", profile, sandbox, unavailable: null,
            };
        }),
    ];
}

/**
 * What the tab knows once the list is there, or null when there is nothing to choose. `selection`: what was selected before.
 * `isChosen`: the person chose it; false for a default. `mustChoose`: the server just refused the default. A default that is gone or not available selects nothing, never the Worker.
 */
export function readySandboxTab({ profiles, sandboxes, defaults, selection = null, mustChoose = false, isChosen = Boolean(selection) }) {
    const choices = sandboxChoices(profiles, sandboxes);
    const wanted = selection ?? defaults.effective;
    const found = choices.find((choice) => toolsSandboxSelectionsEqual(choice.selection, wanted));
    const isDefault = !selection;
    const selected = found && !(isDefault && (mustChoose || found.unavailable)) ? found : null;
    if (choices.length === 1 && selected) return null;
    const name = !isDefault ? "The sandbox that you chose" : defaults.user ? "Your default sandbox" : "The default sandbox";
    return {
        status: "ready", choices, defaults, selectedId: selected?.id ?? null, isChosen, detail: null,
        missing: selected ? null : `${name} ${found ? "is not available" : "no longer exists"}.`,
    };
}

/** What the tab knows when "Tool sandboxes" was turned off while the dialog was open: only the Worker, and the person chooses it. */
export function sandboxTabWhenOff(selection) {
    const isWorker = selection?.kind === "null";
    return {
        status: "ready", choices: [WORKER_CHOICE], defaults: { deployment: WORKER_CHOICE.selection, user: null, effective: WORKER_CHOICE.selection },
        selectedId: isWorker ? WORKER_CHOICE.id : null, detail: null, missing: isWorker ? null : "Sandboxes are off for you now.",
    };
}

/**
 * The tab as the chosen identity sees it. An identity that takes no sandbox (`sandbox: false` in the list of identities) runs
 * on the Worker: a default does not apply to it, and a sandbox that the person chose blocks Create until they change it.
 */
export function dialogSandbox(modal) {
    const { sandbox, identity } = modal ?? {};
    if (sandbox?.status !== "ready" || identity?.options?.find((row) => row.id === identity.selectedId)?.sandbox !== false) return sandbox;
    return {
        ...sandbox, missing: null, defaults: { ...sandbox.defaults, effective: WORKER_CHOICE.selection, user: null },
        selectedId: sandbox.isChosen ? sandbox.selectedId : WORKER_CHOICE.id,
        choices: sandbox.choices.map((choice) => (choice.kind === "null" ? choice
            : { ...choice, unavailable: "The chosen identity cannot use a sandbox. Choose the Worker." })),
    };
}

export const selectedSandboxChoice = (sandbox) => sandbox?.choices?.find((choice) => choice.id === sandbox.selectedId) ?? null;

/** Why the dialog cannot create now, as a text, or null. Without the list, the server takes the default. */
export function sandboxTabBlock(sandbox) {
    if (sandbox?.status !== "ready") return null;
    const selected = selectedSandboxChoice(sandbox);
    return selected ? selected.unavailable : "Choose a sandbox first.";
}

/** "your default", "cluster default" or "default", for the choice that a new session gets by itself. */
function defaultMark(choice, defaults) {
    if (!toolsSandboxSelectionsEqual(choice.selection, defaults.effective)) return null;
    if (defaults.user) return "your default";
    return choice.kind === "null" ? "default" : "cluster default";
}

function sandboxLine(sandbox, selected) {
    if (sandbox.status === "loading") return { name: "Your default", mark: null, warn: false, action: "Change" };
    if (sandbox.status === "error") return { name: "The list cannot be read. The session gets your default.", mark: null, warn: true, action: "Open" };
    if (!selected) return { name: `Please choose. ${sandbox.missing}`, mark: null, warn: true, action: "Choose" };
    return { name: selected.label, mark: defaultMark(selected, sandbox.defaults) ?? "your choice", warn: Boolean(selected.unavailable), action: "Change" };
}

function idleStopText(seconds) {
    if (!seconds) return "Only when you stop it";
    const [amount, unit] = seconds % 3_600 === 0 ? [seconds / 3_600, "hour"] : [Math.max(1, Math.round(seconds / 60)), "minute"];
    return `After ${amount} ${unit}${amount === 1 ? "" : "s"} without work. The next command starts it again`;
}

function sandboxFacts({ kind, profile }) {
    if (kind === "null") return [["Isolation", "None"]];
    if (!profile) return [];
    return [
        ...(profile.accessSummary ? [["Isolation", profile.accessSummary]] : []),
        ["Stops", idleStopText(profile.idleTimeoutSeconds)],
        ["Background commands", profile.supportsBackground ? "Yes" : "No"],
        ...(profile.programs?.length ? [["Programs", profile.programs.join(", ")]] : []),
    ];
}

/** What the tab and the line of the first tab show. */
export function sandboxTabView(sandbox, titles = {}) {
    const selected = selectedSandboxChoice(sandbox);
    const texts = selected?.kind === "null" ? WORKER_TEXTS : selected?.profile;
    return {
        status: sandbox.status,
        error: sandbox.error ?? null,
        missing: sandbox.missing ?? null,
        line: sandboxLine(sandbox, selected),
        choices: (sandbox.choices ?? []).map((choice) => ({ ...choice, mark: defaultMark(choice, sandbox.defaults), isSelected: choice === selected })),
        block: sandboxTabBlock(sandbox),
        details: selected ? {
            label: selected.label, mark: defaultMark(selected, sandbox.defaults), unavailable: selected.unavailable, life: LIFE[selected.kind],
            byProvider: selected.kind !== "null", whenToChoose: texts?.whenToChoose || null, whatToExpect: texts?.whatToExpect ?? [], facts: sandboxFacts(selected),
            shared: selected.kind === "shared" ? { error: sandbox.detail?.error ?? null, summary: buildSharedSandboxPreJoinSummary(selected.sandbox, sandbox.detail?.value, titles) } : null,
        } : null,
    };
}

function makeOpaqueKey(prefix) {
    const rand = typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)
        : Math.random().toString(36).slice(2, 12);
    return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export const createToolsSandboxIdempotencyKey = () => makeOpaqueKey("sbx");

export function extractContributionRows(result, outputSchema = null) {
    if (Array.isArray(result)) return result;
    if (!result || typeof result !== "object") return [];
    const props = outputSchema?.properties;
    if (props && typeof props === "object") {
        let fallback = null;
        for (const [k, s] of Object.entries(props)) {
            if (s?.type === "array" && Array.isArray(result[k])) {
                if (s.items?.type === "object") return result[k];
                fallback ||= k;
            }
        }
        if (fallback) return result[fallback];
    }
    return (Array.isArray(result.rows) && result.rows)
        || (Array.isArray(result.items) && result.items)
        || Object.values(result).find(Array.isArray)
        || [];
}

