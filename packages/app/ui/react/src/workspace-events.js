/**
 * Lightweight workspace event, download, and tool-activity helpers.
 * Kept separate from workspace-pane.js so CanvasFrame and web-app.js do not
 * pull the full WorkspacePane component eagerly into the portal entry chunk.
 */

export function bytesFromBase64(value) {
    const binary = atob(value || "");
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

/**
 * Files changed through the portal (this pane or a canvas app): the others
 * refresh now rather than at their next check. `source` is "pane" or "canvas".
 */
export const WORKSPACE_CHANGED_EVENT = "pilotswarm:workspace-files-changed";

export function announceWorkspaceChange(sessionId, source) {
    try {
        window.dispatchEvent(new CustomEvent(WORKSPACE_CHANGED_EVENT, { detail: { sessionId, source } }));
    } catch {
        // No window (tests): nothing listens.
    }
}

export function downloadBytes(bytes, filename, type = "application/octet-stream") {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Saves base64 content as a file on the person's computer. */
export function downloadBase64(contentBase64, filename, type) {
    downloadBytes(bytesFromBase64(contentBase64), filename, type);
}

// The agent's tool calls, from the session's chat: how many have finished,
// and which files the running editing calls name. One string, so the pane
// re-renders only when it changes.
const FILE_TOOL = /^(edit|create|write|str_replace|str_replace_editor|apply_patch|insert|write_file|create_file|edit_file|multi_edit)$/i;
const activityByChat = new WeakMap();

export function workspaceToolActivity(state, sessionId) {
    const chat = state?.history?.bySessionId?.get?.(sessionId)?.chat;
    if (!Array.isArray(chat)) return "0\u0001";
    // The chat array is replaced when it changes, so one scan per version
    // serves every subscriber and every unrelated state change.
    const cached = activityByChat.get(chat);
    if (cached !== undefined) return cached;
    const value = scanToolActivity(chat);
    activityByChat.set(chat, value);
    return value;
}

function scanToolActivity(chat) {
    let finished = 0;
    const running = [];
    for (const item of chat) {
        if (item?.kind !== "chat-call") continue;
        if (item.status === "Done" || item.status === "Failed") finished++;
        else if (item.status === "Called" && FILE_TOOL.test(String(item.name || ""))) {
            const args = item.arguments && typeof item.arguments === "object" ? item.arguments : {};
            const target = args.path ?? args.file_path ?? args.filePath ?? args.file;
            if (typeof target === "string" && target) running.push(target);
        }
    }
    return `${finished}\u0001${running.join("\u0002")}`;
}
