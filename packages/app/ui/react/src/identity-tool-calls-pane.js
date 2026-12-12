import React from "react";
import { IDENTITY_TOOL_CALLS_TEXT, identityToolCallsView } from "../../core/src/identity-tool-calls.js";
import { useControllerSelector } from "./use-controller-state.js";

// Inspector → As you: the calls made as the owner in a Run as me session's
// tree. Display fields only; never arguments, results or the full address.
export function IdentityToolCallsPane({ controller, sessionId, mobile = false }) {
    const state = useControllerSelector(controller, (s) => (sessionId ? s.identityToolCalls?.bySessionId?.[sessionId] ?? null : null));
    React.useEffect(() => {
        if (!sessionId) return undefined;
        void controller.refreshIdentityToolCalls(sessionId);
        const timer = window.setInterval(() => { void controller.refreshIdentityToolCalls(sessionId); }, 30_000);
        return () => window.clearInterval(timer);
    }, [controller, sessionId]);
    const text = IDENTITY_TOOL_CALLS_TEXT;
    const rows = identityToolCallsView(state?.rows);
    const columns = ["started", "ended", "tool", "host", "resource", "outcome", "step"];
    return React.createElement("section", { className: `ps-admin-detail ps-identity-tool-calls${mobile ? " is-mobile" : ""}`, "aria-label": text.title },
        React.createElement("div", { className: "ps-admin-workers__head" },
            React.createElement("span", { className: "ps-admin-workers__summary" }, text.timesNote),
            React.createElement("button", { type: "button", className: "ps-mini-button", disabled: Boolean(state?.loading),
                onClick: () => { void controller.refreshIdentityToolCalls(sessionId); } }, text.refresh)),
        React.createElement("p", { className: "ps-admin-console__hint" }, text.intro),
        state?.error ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" }, state.error) : null,
        rows.length === 0
            ? React.createElement("p", { className: "ps-admin-console__hint" }, state?.loading && !state?.fetchedAt ? text.loading : text.empty)
            : mobile
                ? React.createElement("div", { className: "ps-admin-worker-cards" }, rows.map((row, i) =>
                    React.createElement("details", { key: i, className: "ps-admin-worker-card", open: true },
                        React.createElement("summary", null, React.createElement("strong", null, row.tool), React.createElement("span", null, row.outcome)),
                        React.createElement("dl", null, columns.filter((c) => c !== "tool" && c !== "outcome").map((c) =>
                            React.createElement(React.Fragment, { key: c },
                                React.createElement("dt", null, text.columns[c]), React.createElement("dd", null, row[c])))))))
                : React.createElement("div", { className: "ps-admin-workers__scroll" },
                    React.createElement("table", { className: "ps-admin-workers__table" },
                        React.createElement("thead", null, React.createElement("tr", null,
                            columns.map((c) => React.createElement("th", { key: c }, text.columns[c])))),
                        React.createElement("tbody", null, rows.map((row, i) => React.createElement("tr", { key: i },
                            columns.map((c) => React.createElement("td", { key: c }, row[c]))))))));
}
