import React from "react";
import { formatCompactNumber } from "pilotswarm/ui-core";
import { Segmented } from "./segmented.js";

function budgetPlural(n, one, many) {
    return `${n} ${n === 1 ? one : many}`;
}

/**
 * One number format for a WHOLE axis, chosen from its top value.
 *
 * A per-value formatter is right for a table and wrong for a scale: the same
 * y-axis printed 18.4M, 13.8M, 9.21M and 4.60M, and four precisions down one
 * ruler read as four different units.
 */
function fixedScaleFormatter(max) {
    const top = Math.abs(Number(max) || 0);
    const [unit, div] = top >= 1e9 ? ["B", 1e9]
        : top >= 1e6 ? ["M", 1e6]
            : top >= 1e3 ? ["K", 1e3]
                : ["", 1];
    const scaled = top / div;
    const decimals = unit === "" ? 0 : scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return (value) => {
        const v = Number(value);
        if (!Number.isFinite(v)) return "—";
        // Zero is zero in every unit; "0.00M" is noise on the baseline.
        if (v === 0) return "0";
        return `${(v / div).toFixed(decimals)}${unit}`;
    };
}

/**
 * The selected provider's days, with the dashed line at whatever quota the Day
 * cell just showed. The chart is drawn from the same number as the row, so the
 * two cannot disagree.
 */
export function ProviderDayChart({ controller, view }) {
    const series = view.series;
    const row = view.selected;
    const paneProps = {
        className: "ps-budget-chart-pane",
        "data-range-days": String(view.rangeDays),
    };

    // How many dates the x-axis can print is MEASURED, not assumed. "About
    // seven" is right at 1440px and wrong at 390px, where each slot is 15px,
    // "08-16" needs 26px, and every date came out clipped to "08-".
    const [axisNode, setAxisNode] = React.useState(null);
    const [axisWidth, setAxisWidth] = React.useState(0);
    React.useEffect(() => {
        if (!axisNode || typeof ResizeObserver === "undefined") return undefined;
        const measure = () => {
            const next = Math.round(axisNode.getBoundingClientRect().width);
            setAxisWidth((current) => (Math.abs(next - current) < 1 ? current : next));
        };
        const observer = new ResizeObserver(measure);
        observer.observe(axisNode);
        measure();
        return () => observer.disconnect();
    }, [axisNode]);

    const days = series.days;
    const dayCount = days.length;
    const xTicks = React.useMemo(() => {
        const GAP_PX = 5;    // .ps-budget-tl-x gap
        const DATE_PX = 30;  // "08-16" plus a little air, at either axis font size
        const room = axisWidth - ((dayCount - 1) * GAP_PX);
        const fits = axisWidth > 0 ? Math.floor(room / DATE_PX) : 7;
        const maxTicks = Math.max(1, Math.min(7, fits));
        const every = Math.max(1, Math.ceil(dayCount / maxTicks));
        const out = new Set();
        // Anchored on the LAST day, so today is always named and the spacing
        // runs evenly back from it.
        for (let i = dayCount - 1; i >= 0; i -= every) out.add(i);
        return out;
    }, [axisWidth, dayCount]);

    const head = React.createElement("div", { className: "ps-budget-chart-head" },
        React.createElement("span", { className: "ps-budget-chart-title" },
            React.createElement("strong", null, row.subject),
            React.createElement("span", { className: "ps-budget-sub" },
                ` · ${view.usageHeading.toLowerCase()}, by day`)),
        React.createElement("div", { className: "ps-budget-chart-range" },
            React.createElement(Segmented, {
                value: view.rangeDays,
                options: view.rangeOptions,
                label: "Chart range",
                onChange: (days) => controller.setBudgetRangeDays(days).catch(() => {}),
            }),
            React.createElement("span", { className: "ps-budget-sub" }, series.rangeLabel)));

    // A failed read is a failure, never an empty chart: "no usage" and "we could
    // not find out" are different facts and only one is safe to act on.
    if (series.failed) {
        return React.createElement("div", paneProps, head,
            React.createElement("div", { className: "ps-budget-empty is-error", role: "alert" },
                React.createElement("div", null, `The daily usage for ${row.subject} could not be read.`),
                React.createElement("div", { className: "ps-budget-sub" }, series.error)));
    }
    if (series.loading && !series.loaded) {
        return React.createElement("div", paneProps, head,
            React.createElement("div", { className: "ps-budget-empty" }, "Reading the daily usage…"));
    }

    const scaleMax = series.scaleMax;
    const ticks = [1, 0.75, 0.5, 0.25, 0];
    const tickText = fixedScaleFormatter(scaleMax);
    const activeDays = days.filter((day) => day.tokens > 0).length;
    const quotaTop = series.quotaPct == null ? null : Math.max(0, Math.min(96, 100 - series.quotaPct));

    const axisEl = React.createElement("div", { className: "ps-budget-xaxis" },
        React.createElement("div", { className: "ps-budget-xaxis-spacer" }),
        // ONE span per column, blank ones included, so a label always sits on
        // its own bar.
        React.createElement("div", { className: "ps-budget-tl-x", ref: setAxisNode },
            days.map((day, index) => React.createElement("span", {
                key: day.dayUtc,
                className: xTicks.has(index) ? "is-tick" : undefined,
            }, xTicks.has(index) ? day.label : ""))));

    return React.createElement("div", paneProps, head,
        // An administrator reading their own share sees a chart of two
        // different subjects. Say which is which, or one reads as the other.
        series.mixedScope ? React.createElement("div", { className: "ps-budget-note is-warn" },
            "The bars are what the whole fleet spent on this provider each day. "
            + "The dashed line is YOUR share of the daily limit, not the limit itself. "
            + "Tick “Show overall usage” to read both as the provider's.") : null,
        series.stale ? React.createElement("div", { className: "ps-budget-empty is-error", role: "alert" },
            React.createElement("div", null, "These figures are from an earlier read. The most recent read failed."),
            React.createElement("div", { className: "ps-budget-sub" }, series.error)) : null,
        React.createElement("div", { className: "ps-budget-chart" },
            React.createElement("div", { className: "ps-budget-yaxis-title" }, "tokens"),
            React.createElement("div", { className: "ps-budget-plotwrap" },
                React.createElement("div", { className: "ps-budget-yaxis" },
                    // A range with nothing in it and no limit gets no ruler:
                    // every tick on it would be a number nobody spent.
                    scaleMax > 0
                        ? ticks.map((frac) => React.createElement("div", {
                            key: `t${frac}`, className: "ps-budget-ytick", style: { top: `${(1 - frac) * 100}%` },
                        }, tickText(scaleMax * frac)))
                        : null),
                React.createElement("div", { className: "ps-budget-plot" },
                    scaleMax > 0
                        ? ticks.map((frac) => React.createElement("div", {
                            key: `g${frac}`, className: "ps-budget-gridline", style: { top: `${(1 - frac) * 100}%` },
                        }))
                        : null,
                    // The dashed line IS the Day cell's quota, the same object
                    // the row printed. There is nothing to draw when the day is
                    // uncapped.
                    quotaTop == null ? null : React.createElement("div", {
                        className: "ps-budget-tl-median", style: { top: `${quotaTop}%` },
                    }, React.createElement("span", null, `the Day limit · ${series.quotaLabel} a day`)),
                    React.createElement("div", { className: "ps-budget-bars" },
                        days.map((day) => React.createElement("div", {
                            key: day.dayUtc,
                            className: `ps-budget-tl-col${day.tokens === 0 ? " is-idle" : ""}`
                                + `${series.quotaTokens != null && day.tokens > series.quotaTokens ? " is-over" : ""}`,
                            title: `${day.label} · ${day.tokens
                                ? `${day.tokens.toLocaleString("en-US")} tokens · ${budgetPlural(day.turns, "chat turn", "chat turns")} · ${budgetPlural(day.operations, "operation", "operations")}`
                                : day.operations > 0 ? `${budgetPlural(day.operations, "operation", "operations")} · ${day.unknownUsageOperations} unknown usage` : "no usage"}`,
                        },
                        React.createElement("div", {
                            className: "ps-budget-tl-bar",
                            // An idle day keeps a hairline so the column is
                            // visibly a day that happened, not a gap.
                            style: { height: day.tokens === 0 ? "2px" : `${Math.max(1, day.pct)}%` },
                        })))),
                    series.empty
                        ? React.createElement("div", { className: "ps-budget-noaxis" },
                            `No token usage on ${row.subject} in this range.`)
                        : null)),
            axisEl,
            React.createElement("div", { className: "ps-budget-xaxis-title" },
                `Daily totals · UTC · ${series.rangeLabel.toLowerCase()}`),
            React.createElement("div", { className: "ps-budget-legend" },
                React.createElement("span", null, `Peak ${series.peakLabel} tokens/day`),
                React.createElement("span", null, `${activeDays} of ${dayCount} days used`),
                series.quotaTokens != null
                    ? React.createElement("span", null, `Dashed line: ${series.quotaLabel} a day`)
                    : React.createElement("span", null, "No daily limit, so no line"))));
}

export function ProviderSystemSpend({ view }) {
    const spend = view.systemSpend;
    if (!spend) return null;
    const modelLabel = (label) => String(label || "").startsWith(`${view.selectedProvider}:`)
        ? String(label).slice(view.selectedProvider.length + 1)
        : String(label || "Unknown model");
    return React.createElement("section", { className: "ps-budget-system-spend", "aria-label": "System spend" },
        React.createElement("div", { className: "ps-budget-chart-head" },
            React.createElement("span", { className: "ps-budget-chart-title" },
                React.createElement("strong", null, "System spend")),
            React.createElement("span", { className: "ps-budget-sub" }, spend.rangeLabel)),
        spend.loading && !spend.loaded
            ? React.createElement("div", { className: "ps-budget-empty" }, "Reading system spend…")
            : null,
        spend.error
            ? React.createElement("div", { className: "ps-budget-empty is-error", role: "alert" }, spend.error)
            : null,
        spend.loaded ? React.createElement(React.Fragment, null,
            // The headline: total tokens and turns as two stat tiles, then a
            // per-model table with a share bar so the mix reads at a glance
            // (77.9M of 94.7M on one model is the fact that matters).
            React.createElement("div", { className: "ps-budget-system-stats" },
                React.createElement("div", { className: "ps-budget-system-stat" },
                    React.createElement("strong", null, spend.tokensLabel),
                    React.createElement("span", null, "tokens")),
                React.createElement("div", { className: "ps-budget-system-stat" },
                    React.createElement("strong", null, formatCompactNumber(spend.turns)),
                    React.createElement("span", null, spend.turns === 1 ? "turn" : "turns")),
                React.createElement("div", { className: "ps-budget-system-stat" },
                    React.createElement("strong", null, formatCompactNumber(spend.operations)),
                    React.createElement("span", { title: `${spend.unknownUsageOperations} without complete provider usage` }, "operations")),
                spend.unknownUsageOperations > 0
                    ? React.createElement("div", { className: "ps-budget-system-stat" },
                        React.createElement("strong", null, formatCompactNumber(spend.unknownUsageOperations)),
                        React.createElement("span", null, "unknown usage"))
                    : null,
                spend.turns > 0
                    ? React.createElement("div", { className: "ps-budget-system-stat" },
                        React.createElement("strong", null, formatCompactNumber(Math.round(spend.turnTokens / spend.turns))),
                        React.createElement("span", null, "tokens / turn"))
                    : null),
            spend.models.length
                ? React.createElement("table", { className: "ps-budget-system-models" },
                    React.createElement("thead", null,
                        React.createElement("tr", null,
                            React.createElement("th", { scope: "col" }, "Model"),
                            React.createElement("th", { scope: "col", className: "is-num" }, "Tokens"),
                            React.createElement("th", { scope: "col", className: "is-share" }, "Share"),
                            React.createElement("th", { scope: "col", className: "is-num" }, "Turns"),
                            React.createElement("th", { scope: "col", className: "is-num" }, "Operations"),
                            React.createElement("th", { scope: "col", className: "is-num" }, "Unknown"))),
                    React.createElement("tbody", null,
                        spend.models.map((model) => {
                            const share = spend.tokens > 0 ? model.tokens / spend.tokens : 0;
                            const pct = Math.round(share * 100);
                            return React.createElement("tr", { key: model.key },
                                React.createElement("td", { className: "ps-budget-system-model-name" }, modelLabel(model.label)),
                                React.createElement("td", { className: "is-num" }, model.tokensLabel),
                                React.createElement("td", { className: "is-share" },
                                    React.createElement("span", { className: "ps-budget-system-bar", role: "img", "aria-label": `${pct}% of system spend` },
                                        React.createElement("span", { className: "ps-budget-system-bar-fill", style: { width: `${Math.max(share > 0 ? 1 : 0, share * 100)}%` } })),
                                    React.createElement("span", { className: "ps-budget-system-pct" }, `${pct}%`)),
                                React.createElement("td", { className: "is-num" }, formatCompactNumber(model.turns)),
                                React.createElement("td", { className: "is-num" }, formatCompactNumber(model.operations)),
                                React.createElement("td", { className: "is-num" }, formatCompactNumber(model.unknownUsageOperations)));
                        })))
                : React.createElement("div", { className: "ps-budget-sub" }, "No system spend in this range.")) : null);
}
