/**
 * ToolsSandbox admin operations, and the helpers that only the admin pane uses. The admin pane is a lazily
 * loaded surface, so this module loads with it and stays out of the portal's startup code. Each operation
 * takes the controller first; PilotSwarmUiController keeps same-named methods that load this module and
 * delegate to it.
 */
import {
    createToolsSandboxIdempotencyKey,
    extractContributionRows,
    formatToolsSandboxRefusal,
    formatToolsSandboxWorkspace,
} from "./tools-sandbox.js";

export function setAdminToolsSandboxIncludeDeleted(controller, includeDeleted) {
    const next = Boolean(includeDeleted);
    controller._patchAdminSandboxes({ includeDeleted: next });
    void controller.refreshAdminToolsSandboxes({ includeDeleted: next }).catch(() => {});
}

export function dismissAdminToolsSandboxMutationError(controller) {
    controller._patchAdminSandboxes({ mutation: { pending: null, error: null } });
}

export async function createAdminToolsSandbox(controller, { name, profileId, workspace = null, idempotencyKey = null } = {}) {
    const key = idempotencyKey || createToolsSandboxIdempotencyKey();
    return controller._runSandboxMutation("create", async () => {
        const receipt = await controller.transport.createToolsSandbox({ name, profileId, workspace, idempotencyKey: key });
        const wsLabel = formatToolsSandboxWorkspace(receipt?.workspace).checkoutLabel;
        if (receipt?.sandboxId && wsLabel) {
            const prevWs = controller.getState().admin?.sandboxes?.workspacesById || {};
            controller._patchAdminSandboxes({ workspacesById: { ...prevWs, [receipt.sandboxId]: wsLabel } });
        }
        await controller.refreshAdminToolsSandboxes();
        return { receipt };
    }, { op: "createToolsSandbox", unavailable: "Creating a sandbox is not available.", extra: { idempotencyKey: key } });
}

export async function detachAdminToolsSandboxSession(controller, sandboxId, sessionId, version) {
    return controller._runSandboxMutation("detach", async () => {
        const result = await controller.transport.detachToolsSandboxSession({ sandboxId, sessionId, version });
        await controller.refreshAdminToolsSandboxes();
        return { result };
    }, { op: "detachToolsSandboxSession", unavailable: "Detaching a session is not available.", refreshOnVersionConflict: true });
}

export async function deleteAdminToolsSandbox(controller, sandboxId, version) {
    return controller._runSandboxMutation("delete", async () => {
        const result = await controller.transport.deleteToolsSandbox({ sandboxId, version });
        await controller.refreshAdminToolsSandboxes();
        return { result };
    }, { op: "deleteToolsSandbox", unavailable: "Deleting a sandbox is not available.", refreshOnVersionConflict: true });
}

/**
 * Restart the sandbox of a session. The answer comes when it runs again, or with the reason why it does not. Meanwhile the open
 * details read its state (`shouldSyncSessionDetail`).
 */
export async function restartToolsSandbox(controller, sessionId) {
    const { sandboxId } = controller.getState().sessions.byId[sessionId].toolsSandbox;
    const setRestart = (restart) => controller._patchAdminSandboxes({ restarts: { ...controller.getState().admin?.sandboxes?.restarts, [sessionId]: restart } });
    const show = (computeState) => {
        for (const session of Object.values(controller.getState().sessions.byId)) {
            if (session?.sessionId !== sessionId && (!sandboxId || session?.toolsSandbox?.sandboxId !== sandboxId)) continue;
            controller.dispatch({ type: "sessions/merged", session: { ...session, toolsSandbox: { ...session.toolsSandbox, computeState } } });
        }
    };
    setRestart({ pending: true });
    show("stopping");
    try {
        const { state } = await controller.transport.restartToolsSandbox({ sessionId });
        show(state);
        setRestart(null);
    } catch (error) {
        // Without an answer of the server, for example after the time limit of a proxy, the restart goes on: the state tells how it went.
        const answered = error?.status && ![502, 504].includes(error.status);
        setRestart(answered ? { error: error.message } : null);
        await controller.syncSessionDetail(sessionId).catch(() => {});
    }
    if (controller.getState().admin?.visible) await controller.refreshAdminToolsSandboxes();
}

/** What "Manage session" says about the sandbox of a session: `line`, a `note` above it, and if it can be restarted. */
export function toolsSandboxStateLine({ label, computeState, isOver = false, isDetached = false, pending = false }) {
    // Between the stop and the start of a restart.
    const state = isDetached ? "detached" : pending && (computeState === "stopped" || !computeState) ? "starting" : computeState || "not started";
    return {
        line: `${state[0].toUpperCase()}${state.slice(1)} · ${label}`,
        note: isOver ? "The session is over, so its sandbox does not start again. The files in its folders stay. Other files of the sandbox are deleted."
            : state === "stopped" || state === "not started" ? "It starts with the agent's next command." : "Where the commands of this session run.",
        canRestart: !pending && (state === "starting" || state === "running"),
    };
}

const LISTED = 5;
const commandName = (call) => call.description || (call.toolName === "workflow_script" ? "A Workflow script" : call.toolName);

/**
 * What a restart ends, before the person confirms it. `detail`: the sandbox, or null if it could not be read. `sessionId`: the
 * session that is open. `titleOf`: the title of a session.
 */
export function toolsSandboxRestartQuestion({ detail, shared = false, sessionId, titleOf = (id) => id }) {
    const after = "Files in its folders stay. Programs end, and other files can be lost. It starts again at once.";
    if (!Array.isArray(detail?.openCalls)) {
        return { who: shared ? "Other sessions can use it too." : null, ends: "Commands that still run in it end.", groups: [], after };
    }
    const users = (detail.members || []).filter((member) => member.membershipState === "active" && member.sessionId !== sessionId).length;
    const bySession = new Map();
    for (const call of detail.openCalls) bySession.set(call.sessionId, [...(bySession.get(call.sessionId) || []), commandName(call)]);
    const count = detail.openCalls.length;
    return {
        who: shared && users > 0 ? `${users} other ${users === 1 ? "session uses" : "sessions use"} it too.` : null,
        ends: count === 0 ? "No command runs in it now." : `This ends ${count} ${count === 1 ? "command" : "commands"}:`,
        groups: [...bySession].sort(([a], [b]) => Number(b === sessionId) - Number(a === sessionId)).map(([id, commands]) => ({
            title: !shared ? null : id === sessionId ? "This session" : titleOf(id),
            commands: commands.length > LISTED ? [...commands.slice(0, LISTED), `and ${commands.length - LISTED} more`] : commands,
        })),
        after,
    };
}

export async function retireAdminToolsSandbox(controller, sandboxId, version, { dryRun = false, reason = undefined } = {}) {
    return controller._runSandboxMutation(dryRun ? "retirePreview" : "retire", async () => {
        const result = await controller.transport.retireToolsSandbox({
            sandboxId,
            version,
            dryRun: Boolean(dryRun),
            ...(reason !== undefined ? { reason } : {}),
        });
        if (!dryRun) await controller.refreshAdminToolsSandboxes();
        return { result };
    }, { op: "retireToolsSandbox", unavailable: "Retiring a sandbox is not available.", refreshOnVersionConflict: true });
}

/**
 * What the person is asked to confirm: `{ kind, sandboxId, version, … }`. The version belongs to what the question shows. A retire
 * shows the sessions that it detaches, so its version comes with them.
 */
export async function askToolsSandboxAction(controller, action) {
    if (action.kind !== "retire") return { action };
    const { ok, error, result } = await retireAdminToolsSandbox(controller, action.sandboxId, action.version, { dryRun: true });
    return ok ? { action: { ...action, version: result.version, affectedSessions: result.affectedSessions || [] } } : { error };
}

/** Does what the person confirmed. If the sandbox changed since, nothing happens, and `action` is the question to ask again. */
export async function confirmToolsSandboxAction(controller, action, { reason } = {}) {
    const { kind, sandboxId, version } = action;
    const outcome = kind === "delete" ? await deleteAdminToolsSandbox(controller, sandboxId, version)
        : kind === "detach" ? await detachAdminToolsSandboxSession(controller, sandboxId, action.sessionId, version)
        : await retireAdminToolsSandbox(controller, sandboxId, version, { reason });
    if (outcome.error?.code !== "VERSION_CONFLICT") return outcome;
    const { list = [], detail } = controller.getState().admin.sandboxes;
    const versions = [detail, ...list].filter((row) => row?.sandboxId === sandboxId).map((row) => row.version);
    const again = await askToolsSandboxAction(controller, { ...action, version: Math.max(version, ...versions) });
    return {
        ok: false,
        action: again.action || action,
        error: again.error || formatToolsSandboxRefusal("This sandbox changed. Nothing was done. Check it and confirm again."),
    };
}

/** The folder of the form "New sandbox". A folder needs its root: without one it would count as no choice. */
export function toolsSandboxFormWorkspace(workspaceRoot, workspaceFolder) {
    const root = workspaceRoot.trim();
    const folder = workspaceFolder.trim();
    if (folder && !root) return { error: formatToolsSandboxRefusal("Enter the workspace root of this folder too, or leave both empty.") };
    return { workspace: root ? { root, ...(folder ? { folder } : {}) } : null };
}

export async function setAdminToolsSandboxDefault(controller, scope, selection) {
    return controller._runSandboxMutation(`default:${scope}`, async () => {
        const result = await controller.transport.setToolsSandboxDefault({ scope, selection });
        controller._patchAdminSandboxes({
            defaults: {
                deployment: result?.deployment || { kind: "null" },
                user: result?.user ?? null,
                effective: result?.effective || { kind: "null" },
            },
        });
        // A list that was asked before this still has the old default.
        if (controller.getState().admin.sandboxes.loading) await controller.refreshAdminToolsSandboxes();
        return { result };
    }, { op: "setToolsSandboxDefault", unavailable: "Setting a default sandbox is not available." });
}

export async function invokeAdminContributionOperation(controller, _contributionId, operation, input = {}) {
    if (typeof controller.transport.invokeAdminOperation !== "function") {
        return { ok: false, error: formatToolsSandboxRefusal("Host administration operations are not available.") };
    }
    const patchOp = (patch) => controller.dispatch({ type: "admin/sandboxes/contributionOp", operation, patch });
    const isOpen = controller.openQuestion(`contribution ${operation}`);
    patchOp({ loading: true, error: null });
    try {
        const res = await controller.transport.invokeAdminOperation({ operation, input });
        const result = res && Object.prototype.hasOwnProperty.call(res, "result") ? res.result : res;
        if (isOpen()) patchOp({ loading: false, error: null, result, fetchedAt: Date.now() });
        return { ok: true, result };
    } catch (error) {
        const refusal = formatToolsSandboxRefusal(error);
        if (isOpen()) patchOp({ loading: false, error: refusal });
        return { ok: false, error: refusal };
    }
}

export function toolsSandboxSelectionToKey(s) {
    if (!s) return "__default__";
    if (s.kind === "dedicated" && s.profileId) return `dedicated:${s.profileId}`;
    if (s.kind === "shared" && s.sandboxId) return `shared:${s.sandboxId}`;
    return "null";
}

export function keyToToolsSandboxSelection(key) {
    if (!key || key === "__default__") return null;
    if (key.startsWith("dedicated:")) return { kind: "dedicated", profileId: key.slice(10) };
    if (key.startsWith("shared:")) return { kind: "shared", sandboxId: key.slice(7) };
    return { kind: "null" };
}

export function toolsSandboxCreateSignature({ name = "", profileId = "", workspaceRoot = "", workspaceFolder = "" } = {}) {
    return JSON.stringify([name, profileId, workspaceRoot, workspaceFolder].map((v) => String(v).trim()));
}

export function extractContributionSelectOptions(result, outputSchema = null) {
    return extractContributionRows(result, outputSchema).map((item) => {
        if (typeof item === "string" || typeof item === "number") return { value: String(item), label: String(item) };
        if (item && typeof item === "object") {
            const value = item.value ?? item.id ?? item.key ?? item.name ?? "";
            return { value: String(value), label: String(item.label ?? item.name ?? item.title ?? value) };
        }
        return null;
    }).filter((opt) => opt && opt.value !== "");
}
