import React from "react";

const h = React.createElement;

function RefusalAlert({ refusal, title = null, onRetry = null }) {
    if (!refusal) return null;
    return h("div", { className: "ps-sandbox-refusal", role: "alert" },
        h("div", { className: "ps-sandbox-refusal__body" },
            title ? h("strong", { className: "ps-sandbox-refusal__title" }, title) : null,
            refusal.code ? h("span", { className: "ps-sandbox-refusal__code" }, refusal.code) : null,
            h("span", { className: "ps-sandbox-refusal__message" }, refusal.message),
            refusal.retryHint ? h("span", { className: "ps-sandbox-refusal__hint" }, refusal.retryHint) : null),
        onRetry
            ? h("button", { type: "button", className: "ps-mini-button", onClick: onRetry }, "Retry")
            : null);
}

function StateBadge({ state }) {
    if (!state) return null;
    const tone = state === "running" ? "is-ok"
        : (state === "deleting" || state === "deleted") ? "is-bad"
        : (state === "preparing" || state === "starting") ? "is-warn"
        : "is-muted";
    return h("span", { className: `ps-sandbox-badge ${tone}` }, state);
}

function SharedSandboxFacts({ shared, onRetry }) {
    if (shared.error) return h(RefusalAlert, { title: "Details unavailable", refusal: shared.error, onRetry });
    const summary = shared.summary;
    if (!summary) return h("div", { className: "ps-sandbox-tab__muted", role: "status" }, "Loading its folder, members and commands…");
    const chips = (items) => (items.length ? h("span", { className: "ps-sandbox-chips" }, items.map(([key, text]) => h("span", { key, className: "ps-sandbox-chip" }, text))) : null);
    return h(React.Fragment, null,
        h("div", { className: "ps-sandbox-tab__notice" }, summary.uncommittedChangesNotice),
        h("dl", { className: "ps-sandbox-tab__facts" },
            h("dt", null, "Folder"),
            h("dd", null, summary.checkout, " ", chips(summary.folders.map((folder) => [folder.name, `${folder.name} (${folder.accessLabel})`]))),
            h("dt", null, "In it now"),
            h("dd", null, summary.members.length ? chips(summary.members.map((member) => [member.sessionId, member.title])) : "No session"),
            h("dt", null, "Commands"),
            h("dd", null, summary.hasActiveProcesses
                ? `${summary.activeCallCount} running${summary.hasWriterLease ? ", one writes to the folder" : ""}`
                : "None running")));
}

/** The tab "Sandbox" of the create-session dialog: the list, and what to expect from the selected one. */
export function SandboxTabPanel({ controller, view }) {
    const listRef = React.useRef(null);
    const detailsRef = React.useRef(null);
    const waitsOnTab = React.useRef(false);
    const selectedId = view.choices.find((choice) => choice.isSelected)?.id ?? null;
    const { details } = view;
    // The focus goes to the selected row, or to Retry, except while the person moves along the tabs.
    React.useEffect(() => {
        const target = listRef.current?.querySelector('[aria-checked="true"]') ?? listRef.current?.querySelector("button");
        const focused = document.activeElement;
        if (!target) {
            // Loading: the button that brought the person here is gone, so the focus waits on the tab.
            waitsOnTab.current = focused === document.body;
            if (waitsOnTab.current) document.getElementById("ps-session-tab-sandbox")?.focus();
            return;
        }
        if (focused?.getAttribute("role") !== "tab" || waitsOnTab.current) target.focus({ preventScroll: true });
        waitsOnTab.current = false;
        if (!detailsRef.current) return;
        // The first part and the row are in view, also on a phone, where the details stand under the row.
        detailsRef.current.scrollTop = 0;
        detailsRef.current.querySelector("section")?.scrollIntoView({ block: "nearest" });
        target.scrollIntoView({ block: "nearest" });
    }, [selectedId, view.status]);

    if (view.status === "loading") return h("div", { className: "ps-sandbox-tab__muted", role: "status" }, "Loading the sandboxes…");
    if (view.status === "error") {
        return h("div", { ref: listRef, className: "ps-sandbox-tab" },
            h(RefusalAlert, { title: "The list of sandboxes cannot be read.", refusal: view.error, onRetry: () => void controller.retrySandboxTab() }),
            h("p", { className: "ps-sandbox-tab__muted" }, "You can still create the session. It gets your default sandbox."));
    }
    const mark = (text) => (text ? h("span", { className: "ps-sandbox-badge is-ok" }, text) : null);
    const selectedIndex = view.choices.findIndex((choice) => choice.isSelected);
    // On a phone, the details stand between the selected row and the rows after it (CSS order).
    const after = (index) => (selectedIndex >= 0 && index > selectedIndex ? " is-after" : "");
    const rows = view.choices.map((choice, index) => h(React.Fragment, { key: choice.id },
        choice.group !== view.choices[index - 1]?.group ? h("div", { className: `ps-sandbox-tab__group${after(index)}` }, choice.group) : null,
        h("button", {
            type: "button", role: "radio", "aria-checked": choice.isSelected, tabIndex: choice.isSelected || (!selectedId && index === 0) ? 0 : -1,
            className: `ps-list-button ps-sandbox-tab__row${choice.isSelected ? " is-selected" : ""}${after(index)}`,
            onClick: () => void controller.selectSandboxTabChoice(choice.id),
        },
            h("span", { className: "ps-sandbox-tab__dot", "aria-hidden": "true" }),
            h("span", { className: "ps-sandbox-tab__name" }, h("strong", null, choice.label), h("small", null, choice.summary)),
            choice.unavailable ? h("span", { className: "ps-sandbox-badge is-bad" }, "not available") : h(StateBadge, { state: choice.sandbox?.state }),
            mark(choice.mark))));
    const part = (title, content, byProvider = false) => h("section", { className: `ps-sandbox-tab__part${byProvider ? " is-provider" : ""}` }, h("h4", null, title), content);
    return h("div", { className: "ps-sandbox-tab" },
        h("div", { ref: listRef, className: "ps-sandbox-tab__list", role: "radiogroup", "aria-label": "Sandbox" }, rows),
        h("div", { ref: detailsRef, className: `ps-sandbox-tab__details${details ? "" : " is-missing"}`, "aria-live": "polite" }, details
            ? h(React.Fragment, null,
                h("h3", null, details.label, " ", mark(details.mark)),
                h("p", { className: "ps-sandbox-tab__muted" }, details.life),
                details.unavailable ? h(RefusalAlert, { refusal: { message: details.unavailable } }) : null,
                // First: a person must see at once that others work in it.
                details.shared ? part("Now", h(SharedSandboxFacts, { shared: details.shared, onRetry: () => void controller.selectSandboxTabChoice(selectedId) })) : null,
                details.whenToChoose ? part("Choose it", details.whenToChoose, details.byProvider) : null,
                details.whatToExpect.length ? part("What to expect", h("ul", null, details.whatToExpect.map((line, index) => h("li", { key: index }, line))), details.byProvider) : null,
                details.facts.length ? part("Details", h("dl", { className: "ps-sandbox-tab__facts" }, details.facts.flatMap(([name, value]) => [h("dt", { key: name }, name), h("dd", { key: `${name}:` }, value)]))) : null)
            : h("p", { className: "ps-sandbox-tab__missing" }, `${view.missing} ${view.choices.length > 1 ? "Choose one from the list." : "Choose the Worker, or cancel."}`)),
        h("p", { className: "ps-sandbox-tab__hint" }, "Your default is set in Settings, Sandboxes."));
}
