import React from "react";

/**
 * One sheet for every change on this surface. Local state, no shared slot: a
 * refused write is READ where the person is looking rather than dismissed, and
 * the sheet stays open so the value that was refused is still on screen.
 */
export function BudgetSheet({ title, subtitle, children, footNote, confirmLabel, danger = false, busy = false, fullScreen = false,
    disabled = false, error = null, onCancel, onConfirm = null, cancelLabel = "Cancel" }) {
    // aria-modal promises focus stays inside. Keep the promise: Tab cycles
    // within the sheet, and a sheet with no input (Delete, Remove) takes focus
    // itself so the first Tab does not land behind the backdrop.
    const sheetRef = React.useRef(null);
    React.useEffect(() => {
        const root = sheetRef.current;
        if (!root) return undefined;
        const focusables = () => [...root.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')];
        if (!root.contains(document.activeElement)) { const f = focusables(); (f[0] || root).focus(); }
        const onKey = (event) => {
            if (event.key !== "Tab") return;
            const f = focusables();
            if (!f.length) return;
            const first = f[0];
            const last = f[f.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        };
        root.addEventListener("keydown", onKey);
        return () => root.removeEventListener("keydown", onKey);
    }, []);
    // Capture phase, and stopPropagation: the surface's own Escape handler is
    // ALSO on capture and closes the whole workspace. It exempts INPUT/SELECT
    // targets, so a sheet whose focus sat on a button let Escape fall through
    // to it — the sheet AND the surface vanished together.
    React.useEffect(() => {
        const onKey = (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            onCancel();
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [onCancel]);
    return React.createElement("div", {
        className: "ps-budget-sheet-backdrop",
        // preventDefault, or the browser's own default action for this same
        // mousedown moves focus AFTER the close handler has restored it —
        // and it lands on <body>, because a backdrop is a div nothing can
        // focus. Cancel and Escape never hit this, which is why the backdrop
        // was the one close path that still stranded a keyboard user.
        onMouseDown: (event) => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            onCancel();
        },
    },
    React.createElement("div", {
        className: `ps-budget-sheet${fullScreen ? " is-phone-fullscreen" : ""}`, role: "dialog", "aria-modal": "true", "aria-label": title,
        ref: sheetRef, tabIndex: -1,
    },
    React.createElement("div", { className: "ps-budget-sheet-top" },
        React.createElement("div", { className: "ps-budget-sheet-title" }, title),
        subtitle ? React.createElement("div", { className: "ps-budget-sheet-sub" }, subtitle) : null),
    React.createElement("div", { className: "ps-budget-sheet-body" }, children,
        error ? React.createElement("div", { className: "ps-budget-sheet-error", role: "alert" }, error) : null),
    React.createElement("div", { className: "ps-budget-sheet-foot" },
        React.createElement("span", { className: "ps-budget-sheet-note" }, footNote || ""),
        React.createElement("div", { className: "ps-budget-sheet-actions" },
            React.createElement("button", { type: "button", className: "ps-mini-button", onClick: onCancel, disabled: busy }, cancelLabel),
            // `busy` is a change in flight (the label becomes "…"); `disabled`
            // is a form that is not yet valid, where the label stays so the
            // button still says what it will do.
            onConfirm ? React.createElement("button", {
                type: "button",
                className: `ps-mini-button ${danger ? "is-danger" : "is-primary"}`,
                onClick: onConfirm, disabled: busy || disabled,
            }, busy ? "…" : confirmLabel) : null))));
}

/**
 * A labelled field inside a sheet. A <div>, not a <label>: a <label> wrapping a
 * segmented control gives its FIRST button an accessible name that swallows
 * every sibling's text ("Period Daily Weekly Monthly"), so a screen reader
 * cannot tell the options apart.
 */
export function SheetField({ label, hint, children }) {
    return React.createElement("div", { className: "ps-budget-field", role: "group", "aria-label": label },
        React.createElement("span", { className: "ps-budget-label" }, label),
        children,
        hint ? React.createElement("span", { className: "ps-budget-field-hint" }, hint) : null);
}
