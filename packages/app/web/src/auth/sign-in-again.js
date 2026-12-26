import React from "react";

export function SignInAgainBar({ auth }) {
    return React.createElement("div", {
        style: {
            display: "flex", alignItems: "center", justifyContent: "center", gap: 12, padding: 6,
            background: "var(--ps-modal-background)", color: "var(--ps-foreground)", zIndex: 100,
        },
    },
    React.createElement("span", { role: "alert" }, auth.error || "Sign-in required to resume updates."),
    React.createElement("button", {
        type: "button", className: "portal-secondary-button", style: { minHeight: 44 },
        onClick: () => auth.signIn(),
    }, "Sign in again"));
}
