import React from "react";
import { CONNECTED_SESSIONS_TEXT, connectedSessionsView } from "../../core/src/identity-connected-sessions.js";
import { useControllerSelector } from "./use-controller-state.js";

// Settings → Connected sessions: the owner's Run as me session trees that hold
// their sign-in token. Display fields only; a token never reaches the page.
export function ConnectedSessionsPane({ controller, mobile = false, buildSessionLink = () => "" }) {
    const state = useControllerSelector(controller, (s) => s.admin.connectedSessions);
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        void controller.refreshConnectedSessions();
        const timer = window.setInterval(() => {
            setNow(Date.now());
            void controller.refreshConnectedSessions();
        }, 30_000);
        return () => window.clearInterval(timer);
    }, [controller]);
    const rows = connectedSessionsView(state?.rows, now);
    const busy = Boolean(state?.busy);
    const text = CONNECTED_SESSIONS_TEXT;
    const confirmRevoke = (row) => {
        if (window.confirm(`Revoke your approval for "${row.title}" (${row.shortId})? Its next ${row.service} call asks you to Allow again.`))
            void controller.revokeConnectedSession(row.sessionId);
    };
    const confirmRevokeAll = () => {
        if (window.confirm("Revoke your approval for every connected session? Each one asks you to Allow again before it acts as you."))
            void controller.revokeAllConnectedSessions();
    };
    const openLink = (row) => React.createElement("a", { href: buildSessionLink(row.sessionId) || undefined,
        className: "ps-connected-sessions__open", title: row.sessionId }, text.open);
    const revokeButton = (row) => React.createElement("button", { type: "button", className: "ps-mini-button is-danger",
        disabled: busy, onClick: () => confirmRevoke(row), "aria-label": `${text.revoke} ${row.title}` }, text.revoke);
    return React.createElement("section", { className: `ps-admin-detail ps-connected-sessions${mobile ? " is-mobile" : ""}`, "aria-label": text.title },
        React.createElement("div", { className: "ps-admin-workers__head" },
            React.createElement("h3", null, text.title),
            React.createElement("span", { className: "ps-admin-workers__summary" }, "Times are Eastern."),
            rows.length > 0
                ? React.createElement("button", { type: "button", className: "ps-mini-button is-danger", disabled: busy,
                    onClick: confirmRevokeAll }, text.revokeAll)
                : null),
        React.createElement("p", { className: "ps-admin-console__hint" }, text.intro),
        state?.error ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" }, state.error) : null,
        state?.revoke?.state
            ? React.createElement("p", { className: "ps-admin-console__hint", role: "status" },
                state.revoke.state === "revoked" ? text.revoked : text.revoking)
            : null,
        state?.revoke?.auditFailed
            ? React.createElement("div", { className: "ps-admin-console__error", role: "alert" }, text.auditFailed)
            : null,
        rows.length === 0
            ? React.createElement("p", { className: "ps-admin-console__hint" }, state?.loading && !state?.fetchedAt ? "Loading…" : text.empty)
            : mobile
                ? React.createElement("div", { className: "ps-admin-worker-cards" }, rows.map((row) =>
                    React.createElement("details", { key: row.sessionId, className: "ps-admin-worker-card", open: true },
                        React.createElement("summary", null, React.createElement("strong", null, row.title), React.createElement("span", null, row.shortId)),
                        React.createElement("dl", null,
                            [["Service", row.service], ["Last approved", row.lastApprovedAt], ["Token expires", row.expires], ["Last served", row.lastServedAt]]
                                .map(([label, value]) => React.createElement(React.Fragment, { key: label },
                                    React.createElement("dt", null, label), React.createElement("dd", null, value)))),
                        React.createElement("div", { className: "ps-connected-sessions__actions" }, openLink(row), revokeButton(row)))))
                : React.createElement("div", { className: "ps-admin-workers__scroll" },
                    React.createElement("table", { className: "ps-admin-workers__table" },
                        React.createElement("thead", null, React.createElement("tr", null,
                            ["Session", "Service", "Last approved", "Token expires", "Last served", ""]
                                .map((label, i) => React.createElement("th", { key: i }, label)))),
                        React.createElement("tbody", null, rows.map((row) => React.createElement("tr", { key: row.sessionId },
                            React.createElement("td", null, row.title, " ",
                                React.createElement("span", { className: "ps-admin-workers__id" }, row.shortId), " ", openLink(row)),
                            React.createElement("td", null, row.service),
                            React.createElement("td", null, row.lastApprovedAt),
                            React.createElement("td", null, row.expires),
                            React.createElement("td", null, row.lastServedAt),
                            React.createElement("td", null, revokeButton(row))))))),
        React.createElement("p", { className: "ps-admin-console__hint" }, text.note),
        rows.some((row) => row.credentialProviderRevokeUrl)
            ? React.createElement("p", { className: "ps-admin-console__hint" },
                rows.filter((row) => row.credentialProviderRevokeUrl).map((row) =>
                    React.createElement("a", {
                        key: `${row.sessionId}-provider`, href: row.credentialProviderRevokeUrl,
                        target: "_blank", rel: "noopener noreferrer",
                    }, `Emergency? Open ${row.credentialProviderDisplayName} account controls`)))
            : null);
}
