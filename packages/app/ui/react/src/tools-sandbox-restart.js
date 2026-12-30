import React from "react";
import { createPortal } from "react-dom";
import { selectSessionToolsSandbox } from "../../core/src/selectors.js";
import { restartToolsSandbox, toolsSandboxRestartQuestion, toolsSandboxStateLine } from "../../core/src/tools-sandbox-admin.js";
import { ModalDialog } from "./modal-dialog.js";
import { useControllerSelector } from "./use-controller-state.js";

const h = React.createElement;

/** "Manage session", General: the sandbox of the session, its state, and its restart. Nothing for a session on the Worker. */
export function SessionSandboxSection({ controller, sessionId }) {
    // What the lines below are made of: each change draws them again.
    useControllerSelector(controller, (state) => state.sessions.byId[sessionId]?.toolsSandbox);
    const profiles = useControllerSelector(controller, (state) => state.admin?.sandboxes?.profiles);
    const restart = useControllerSelector(controller, (state) => state.admin?.sandboxes?.restarts?.[sessionId]);
    const sandbox = selectSessionToolsSandbox(controller.getState(), sessionId);
    const [asking, setAsking] = React.useState(false);
    // The name of its profile ("Linux") comes with the profiles, and nothing may have read them yet.
    const needsProfiles = sandbox.kind === "dedicated" && !profiles?.length;
    React.useEffect(() => { if (needsProfiles) void controller.refreshAdminToolsSandboxes(); }, [controller, needsProfiles]);
    if (sandbox.kind === "null") return null;
    const { line, note, canRestart } = toolsSandboxStateLine({ ...sandbox, pending: Boolean(restart?.pending) });
    return h(React.Fragment, null,
        h("div", { className: "ps-share-section-label" }, "Sandbox"),
        h("div", { className: "ps-share-section-sub" }, note),
        h("div", { className: "ps-share-add-row ps-manage-sandbox" },
            h("span", { className: "ps-manage-model-current", role: "status" }, line),
            canRestart && controller.transport?.restartToolsSandbox
                ? h("button", { type: "button", className: "ps-mini-button", onClick: () => setAsking(true) }, "Restart sandbox…") : null),
        restart?.error ? h("div", { className: "ps-share-error", role: "alert" }, restart.error) : null,
        asking ? h(RestartDialog, {
            controller, sessionId, sandboxId: sandbox.sandboxId, shared: sandbox.kind === "shared",
            onClose: () => setAsking(false),
            onRestart: () => { setAsking(false); void restartToolsSandbox(controller, sessionId); },
        }) : null);
}

function RestartDialog({ controller, sessionId, sandboxId, shared, onClose, onRestart }) {
    const titleId = React.useId();
    const messageId = React.useId();
    // Null while it loads: the person should know what ends.
    const [question, setQuestion] = React.useState(null);
    React.useEffect(() => {
        let open = true;
        const titleOf = (id) => controller.getState().sessions?.byId?.[id]?.title || "Another session";
        // An administrator does not see the sandbox of another person.
        Promise.resolve(sandboxId ? controller.transport.getToolsSandbox(sandboxId) : null).catch(() => null)
            .then((detail) => { if (open) setQuestion(toolsSandboxRestartQuestion({ detail, shared, sessionId, titleOf })); });
        return () => { open = false; };
    }, [controller, sandboxId, sessionId, shared]);

    return createPortal(
        h("div", { className: "ps-modal-backdrop is-over-dialog", onClick: onClose },
            h(ModalDialog, { className: "ps-modal ps-sandbox-confirm-dialog is-restart", titleId, messageId },
                h("header", { className: "ps-modal-header" },
                    h("h3", { id: titleId, className: "ps-modal-title" }, "Restart this sandbox?")),
                h("div", { className: "ps-sandbox-confirm-dialog__body" },
                    h("div", { id: messageId, className: "ps-sandbox-restart-question" }, question === null ? "Loading…" : [
                        question.who ? h("p", { key: "who" }, question.who) : null,
                        h("p", { key: "ends" }, question.ends),
                        ...question.groups.map(({ title, commands }, index) => h("div", { key: index },
                            title ? h("strong", null, title) : null,
                            h("ul", null, commands.map((command, i) => h("li", { key: i }, command))))),
                        h("p", { key: "after" }, question.after),
                    ])),
                h("footer", { className: "ps-modal-footer ps-sandbox-form__footer" },
                    h("button", { type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
                    h("button", { type: "button", className: "ps-mini-button is-danger", disabled: question === null, onClick: onRestart }, "Restart sandbox")))),
        document.body,
    );
}
