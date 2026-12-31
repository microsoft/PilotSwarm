import React from "react";

/**
 * A segmented control: one of N words.
 *
 * Pressed buttons, not radios. A radiogroup promises the arrow keys move
 * between the options and that only one of them is a tab stop; neither is true
 * here, so this claims no contract it does not keep.
 */
export function Segmented({ value, options, onChange, label = null }) {
    return React.createElement("div", {
        className: "ps-budget-seg", role: "group", "aria-label": label || undefined,
    },
    options.map((option) => React.createElement("button", {
        key: option.value, type: "button", "aria-pressed": value === option.value ? "true" : "false",
        className: `ps-budget-seg-btn${value === option.value ? " is-on" : ""}`,
        onClick: () => onChange(option.value),
    }, option.label)));
}
