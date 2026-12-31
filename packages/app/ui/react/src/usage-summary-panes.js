import React from "react";
import {
    formatCompactNumber,
    selectUsageSummary,
    selectUsageAgents,
} from "pilotswarm/ui-core";
import { useControllerSelector } from "./use-controller-state.js";

function shallowEqualObject(left, right) {
    if (Object.is(left, right)) return true;
    if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        if (!Object.is(left[key], right[key])) return false;
    }
    return true;
}

// ─── Agents tab ─────────────────────────────────────────────────────────

/** Categorical fills for agent segments — readable on light and dark. */
const AGENT_PALETTE = ["#5b8def", "#e8833a", "#3fb27f", "#c95d63", "#8f6fd8", "#2fa8bf", "#c9a227", "#d1699e", "#7a9a3b", "#8a8a8a"];
const agentColor = (i) => AGENT_PALETTE[i % AGENT_PALETTE.length];

/** Stacked-by-agent daily bars, linear axis — same geometry as SummaryChart. */
function AgentStackChart({ view, included }) {
    const W = 720; const H = 210; const padL = 58; const padB = 22; const padT = 8;
    const order = view.agents.filter((a) => included.has(a.agent)).map((a) => a.agent);
    const totals = view.dayKeys.map((day) => {
        const perDay = view.daily.get(day) || new Map();
        return order.reduce((sum, agent) => sum + (perDay.get(agent) || 0), 0);
    });
    const max = Math.max(0, ...totals) || 1;
    const innerH = H - padB - padT;
    const y = (v) => innerH - (v / max) * innerH;
    const n = Math.max(1, view.dayKeys.length);
    const slot = (W - padL) / n;
    const barW = Math.max(3, slot * 0.66);
    const labelEvery = n > 40 ? 10 : (n > 20 ? 5 : 1);
    return React.createElement("svg", {
        className: "ps-summary-chart", viewBox: `0 0 ${W} ${H}`, role: "img",
        "aria-label": `Tokens per day by agent, ${n} days`,
    },
        [0, 0.25, 0.5, 0.75, 1].map((f) => React.createElement("g", { key: f },
            React.createElement("line", { x1: padL, x2: W, y1: padT + innerH - f * innerH, y2: padT + innerH - f * innerH, className: "ps-summary-chart__grid" }),
            React.createElement("text", { x: padL - 6, y: padT + innerH - f * innerH + 3, className: "ps-summary-chart__tick", textAnchor: "end" }, summaryTokens(f * max)))),
        view.dayKeys.map((day, i) => {
            const perDay = view.daily.get(day) || new Map();
            const x = padL + i * slot + (slot - barW) / 2;
            let cum = 0;
            const segs = order.map((agent, ai) => {
                const v = perDay.get(agent) || 0;
                if (v <= 0) return null;
                const y0 = padT + y(cum); cum += v; const y1 = padT + y(cum);
                return React.createElement("rect", { key: agent, x, y: y1, width: barW, height: Math.max(0.5, y0 - y1 - 0.5), fill: agentColor(view.agents.findIndex((a) => a.agent === agent)) });
            });
            const title = `${day}: ${summaryTokens(cum)} tokens\n` + order
                .map((agent) => [agent, perDay.get(agent) || 0]).filter(([, v]) => v > 0)
                .sort((a, b) => b[1] - a[1]).map(([agent, v]) => `${agent}: ${summaryTokens(v)}`).join("\n");
            return React.createElement("g", { key: day, className: "ps-summary-chart__bar" },
                React.createElement("title", null, title),
                segs,
                (i % labelEvery === 0 || i === n - 1)
                    ? React.createElement("text", { x: x + barW / 2, y: H - 6, className: "ps-summary-chart__day", textAnchor: "middle" }, day.slice(5))
                    : null);
        }));
}

const AGENT_SORTS = {
    agent: (a, b) => a.agent.localeCompare(b.agent),
    turns: (a, b) => b.turns - a.turns,
    sessions: (a, b) => b.sessions - a.sessions,
    total: (a, b) => b.total - a.total,
    perTurn: (a, b) => b.perTurn - a.perTurn,
    operations: (a, b) => b.operations - a.operations,
    unknownUsageOperations: (a, b) => b.unknownUsageOperations - a.unknownUsageOperations,
    cacheRead: (a, b) => b.cacheRead - a.cacheRead,
};

function agentsViewDeps(state) {
    const a = state.budget?.agents || {};
    const s = state.budget?.summary || {};
    return [a.loading, a.error, a.fetchedAt, s.days, s.preset, (s.providers || []).join(","), (state.budget?.grid || []).length];
}

/**
 * The Agents tab: the same usage rows as the Cluster summary, pivoted by
 * the agent that ran the turn. The checkbox on each row slices the chart;
 * clicking a column header re-sorts the table. '(none)' is a session bound
 * to no agent — its tokens are real, so it is a row, not an omission.
 */
export function AgentUsagePane({ controller }) {
    const deps = useControllerSelector(controller, agentsViewDeps, shallowEqualObject);
    const view = React.useMemo(() => selectUsageAgents(controller.getState()), [controller, deps]);
    const summaryView = React.useMemo(() => selectUsageSummary(controller.getState()), [controller, deps]);
    React.useEffect(() => {
        if (!view.loaded && !view.loading && !view.error) controller.loadUsageAgents().catch(() => {});
    }, [controller]);

    const [excluded, setExcluded] = React.useState(() => new Set());
    const [sortKey, setSortKey] = React.useState("total");
    const included = React.useMemo(() => new Set(view.agents.map((a) => a.agent).filter((name) => !excluded.has(name))), [view, excluded]);
    const toggleAgent = (name) => setExcluded((prev) => {
        const next = new Set(prev);
        if (next.has(name)) next.delete(name); else next.add(name);
        return next;
    });
    // The header checkbox: one click clears every agent out of the chart,
    // the next brings them all back. Half-filled while the rows disagree.
    const allNames = view.agents.map((a) => a.agent);
    const includedCount = allNames.filter((name) => included.has(name)).length;
    const allIncluded = allNames.length > 0 && includedCount === allNames.length;
    const noneIncluded = includedCount === 0;
    const toggleAll = () => setExcluded(() => (noneIncluded ? new Set() : new Set(allNames)));
    const headerCheckboxRef = React.useCallback((node) => {
        if (node) node.indeterminate = !allIncluded && !noneIncluded;
    }, [allIncluded, noneIncluded]);
    const rows = React.useMemo(() => [...view.agents].sort(AGENT_SORTS[sortKey] || AGENT_SORTS.total), [view, sortKey]);
    const setRange = (days) => controller.setUsageSummaryFilter({ days }).catch(() => {});
    const setProviders = ({ preset, providers }) => controller.setUsageSummaryFilter({ preset, providers }).catch(() => {});
    const sortableHead = (key, label, title) => React.createElement("th", {
        key: label, title: title || "Click to sort by this column",
        style: { cursor: "pointer" },
        onClick: () => setSortKey(key),
    }, label, sortKey === key ? " ▾" : "");

    return React.createElement("div", { className: `ps-summary${view.loading ? " is-loading" : ""}` },
        React.createElement("div", { className: "ps-summary__filters" },
            React.createElement(SummaryProviderPicker, { view: summaryView, onChange: setProviders }),
            React.createElement("div", { className: "ps-budget-seg", role: "group", "aria-label": "Window" },
                SUMMARY_RANGES.map((days) => React.createElement("button", {
                    key: days, type: "button",
                    className: `ps-budget-seg__button${view.days === days ? " is-on" : ""}`,
                    "aria-pressed": view.days === days,
                    onClick: () => setRange(days),
                }, `${days}d`))),
            React.createElement("span", { className: "ps-summary__scope" },
                view.scope === "cluster" ? "Whole cluster, system sessions included" : "Your own usage")),
        view.error ? React.createElement("div", { className: "ps-budget-empty is-error", role: "alert" },
            React.createElement("div", null, "The agent pivot could not be read. "),
            React.createElement("div", { className: "ps-budget-sub" }, view.error)) : null,
        React.createElement("div", { className: "ps-summary__card" },
            React.createElement("div", { className: "ps-summary__card-head" },
                React.createElement("b", null, "Tokens per day, by agent"),
                React.createElement("span", { className: "ps-summary__muted" },
                    `last ${view.days} days · ${summaryTokens(view.windowTotal)} tokens · untick a row below to slice the chart`)),
            view.loaded || view.windowTotal > 0
                ? React.createElement(AgentStackChart, { view, included })
                : null,
            React.createElement("div", { className: "ps-summary__legend", style: { flexWrap: "wrap", marginTop: "6px" } },
                view.agents.map((a, i) => included.has(a.agent) ? React.createElement("span", { key: a.agent },
                    React.createElement("i", { className: "ps-summary-dot", style: { background: agentColor(i) } }), a.agent) : null))),
        React.createElement("div", { className: "ps-summary__card" },
            React.createElement("div", { className: "ps-summary__card-head" },
                React.createElement("b", null, "By agent"),
                React.createElement("span", { className: "ps-summary__muted" }, "Tok/turn uses chat tokens and chat turns only; operations are shown separately")),
            view.agents.length === 0
                ? React.createElement("div", { className: "ps-budget-empty" }, view.loaded ? "No token usage in this window." : (view.loading ? "Reading…" : ""))
                : React.createElement("div", { className: "ps-summary__table-wrap" },
                    React.createElement("table", { className: "ps-summary__table" },
                        React.createElement("thead", null, React.createElement("tr", null,
                            React.createElement("th", { title: noneIncluded ? "Put every agent back in the chart" : "Clear every agent out of the chart" },
                                React.createElement("input", {
                                    type: "checkbox", ref: headerCheckboxRef, checked: allIncluded,
                                    onChange: toggleAll,
                                    "aria-label": noneIncluded ? "Select all agents" : "Clear all agents",
                                })),
                            sortableHead("agent", "Agent"),
                            React.createElement("th", { title: "Distinct model names this agent ran in the window" }, "Models"),
                            sortableHead("turns", "Turns"),
                            sortableHead("operations", "Operations", "Settled non-chat inference operations"),
                            sortableHead("unknownUsageOperations", "Unknown", "Operations that settled without complete provider usage"),
                            sortableHead("sessions", "Sessions"),
                            sortableHead("total", "Total"),
                            sortableHead("perTurn", "Tok/turn", "Window average: chat-turn tokens over chat turns; operations are excluded"),
                            sortableHead("cacheRead", "Cache read"),
                            React.createElement("th", null, "Cache write"),
                            React.createElement("th", null, "Share"),
                            React.createElement("th", null, "Trend"))),
                        React.createElement("tbody", null, rows.map((a) => React.createElement("tr", { key: a.agent },
                            React.createElement("td", null, React.createElement("input", {
                                type: "checkbox", checked: !excluded.has(a.agent),
                                onChange: () => toggleAgent(a.agent), "aria-label": `Include ${a.agent} in the chart`,
                            })),
                            React.createElement("td", { className: "is-model" },
                                React.createElement("i", { className: "ps-summary-dot", style: { background: agentColor(view.agents.findIndex((x) => x.agent === a.agent)) } }),
                                " ", a.agent),
                            React.createElement("td", { title: a.models.join(", ") }, a.models.length <= 2 ? a.models.join(", ") : `${a.models.slice(0, 2).join(", ")} +${a.models.length - 2}`),
                            React.createElement("td", null, a.turns),
                            React.createElement("td", { title: `${a.unknownUsageOperations} without complete provider usage` }, a.operations),
                            React.createElement("td", null, a.unknownUsageOperations),
                            React.createElement("td", null, a.sessions),
                            React.createElement("td", { className: "is-total" }, summaryTokens(a.total)),
                            React.createElement("td", null, summaryTokens(Math.round(a.perTurn))),
                            React.createElement("td", null, summaryTokens(a.cacheRead)),
                            React.createElement("td", null, summaryTokens(a.cacheWrite)),
                            React.createElement("td", { className: "is-share" },
                                React.createElement("i", { className: "ps-summary-share", style: { width: `${Math.max(1, Math.round(a.share * 100))}px` } }),
                                `${(a.share * 100).toFixed(a.share < 0.1 ? 1 : 0)}%`),
                            React.createElement("td", null, React.createElement(SummarySparkline, {
                                values: view.dayKeys.map((day) => { const found = a.daily.find((d) => d.day === day); return found ? Number(found.total) || 0 : 0; }),
                            })))))))));
}

// ─── Cluster summary tab ────────────────────────────────────────────────

const SUMMARY_RANGES = [14, 30, 90];
const SUMMARY_PRESETS = [
    { id: "all", label: "All providers" },
    { id: "shared", label: "Shared providers" },
    { id: "users", label: "User providers" },
];

function summaryPresetLabel(view) {
    if (view.preset === "all") return "All providers";
    if (view.preset === "shared") return "Shared providers";
    if (view.preset === "users") return "User providers";
    const n = view.selectedProviders.length;
    return n === 0 ? "No providers" : (n === 1 ? view.selectedProviders[0] : `${n} providers`);
}

/**
 * The provider picker: three presets and a checkbox per provider. A preset
 * expands to an exact list of names before the request goes out — the
 * database never has to know what "Shared" meant on the day.
 */
function SummaryProviderPicker({ view, onChange }) {
    const [open, setOpen] = React.useState(false);
    const ref = React.useRef(null);
    React.useEffect(() => {
        if (!open) return undefined;
        const onDown = (event) => { if (ref.current && !ref.current.contains(event.target)) setOpen(false); };
        const onKey = (event) => { if (event.key === "Escape") setOpen(false); };
        document.addEventListener("pointerdown", onDown);
        document.addEventListener("keydown", onKey);
        return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey); };
    }, [open]);

    const namesFor = (preset) => (preset === "all" ? [] : view.providers
        .filter((p) => (preset === "shared" ? p.class === "shared" : p.class !== "shared"))
        .map((p) => p.name));
    const checked = new Set(view.preset === "all"
        ? view.providers.map((p) => p.name)
        : (view.preset === "custom" ? view.selectedProviders : namesFor(view.preset)));

    // A preset is a whole answer, so the menu closes on it; a checkbox is
    // one step of a hand-picked list, so the menu stays open for the next.
    const choosePreset = (preset) => { onChange({ preset, providers: namesFor(preset) }); setOpen(false); };
    const toggle = (name) => {
        const next = new Set(checked);
        if (next.has(name)) next.delete(name); else next.add(name);
        onChange({ preset: "custom", providers: Array.from(next) });
    };

    return React.createElement("div", { className: "ps-summary-picker", ref },
        React.createElement("button", {
            type: "button",
            className: `ps-mini-button ps-summary-picker__button${open ? " is-open" : ""}`,
            "aria-haspopup": "listbox",
            "aria-expanded": open,
            "aria-label": "Providers filter",
            onClick: () => setOpen((v) => !v),
        }, summaryPresetLabel(view), " ", React.createElement("span", { "aria-hidden": "true" }, "▾")),
        open ? React.createElement("div", { className: "ps-summary-picker__menu", role: "listbox", "aria-label": "Providers" },
            SUMMARY_PRESETS.map((preset) => React.createElement("button", {
                key: preset.id,
                type: "button",
                role: "option",
                "aria-selected": view.preset === preset.id,
                className: `ps-summary-picker__preset${view.preset === preset.id ? " is-on" : ""}`,
                onClick: () => choosePreset(preset.id),
            }, preset.label)),
            React.createElement("div", { className: "ps-summary-picker__rule", "aria-hidden": "true" }),
            React.createElement("button", {
                type: "button", className: "ps-summary-picker__preset is-clear",
                onClick: () => onChange({ preset: "custom", providers: [] }),
            }, "Clear all"),
            view.providers.length === 0
                ? React.createElement("div", { className: "ps-summary-picker__empty" }, "No providers to choose from.")
                : view.providers.map((p) => React.createElement("label", { key: p.name, className: "ps-summary-picker__row" },
                    React.createElement("input", {
                        type: "checkbox",
                        checked: checked.has(p.name),
                        onChange: () => toggle(p.name),
                        "aria-label": `Include ${p.name}`,
                    }),
                    React.createElement("span", { className: "ps-summary-picker__name" }, p.name),
                    React.createElement("span", { className: `ps-scope-badge is-${p.class}` }, p.class === "shared" ? "shared" : "user")))) : null);
}

function summaryTokens(n) {
    return formatCompactNumber(Number(n) || 0);
}

/**
 * The stacked bar chart: one bar per UTC day, drawn as SVG so it needs no
 * library and scales with the pane. A bar is the day's total, input +
 * output; the input segment is drawn as two — the part that was not in
 * the cache, and the part served from or written to it — because the cache
 * figures are parts of the input, not additions to it.
 * Linear by default; when one day is more than ten times the median of the
 * others, the axis goes to log10(1 + n) so the rest are not hairlines.
 */
function SummaryChart({ series }) {
    const W = 720; const H = 190; const padL = 58; const padB = 22; const padT = 8;
    const totals = series.map((d) => d.total);
    const max = Math.max(0, ...totals);
    // Variant B: strictly linear. A spike is allowed to tower; composition
    const log = false;
    const scale = (v) => (log ? Math.log10(1 + v) : v);
    const top = scale(max) || 1;
    const innerH = H - padB - padT;
    const y = (v) => innerH - (scale(v) / top) * innerH;
    const n = Math.max(1, series.length);
    const slot = (W - padL) / n;
    const barW = Math.max(3, slot * 0.66);
    // Ticks: quarters of the range on a linear axis; powers of ten on a log
    // axis, so the labels are numbers a person recognises (10K, 1M) rather
    // than wherever a quarter of log10(max) happens to land.
    const ticks = log
        ? [0, ...Array.from({ length: Math.floor(Math.log10(Math.max(10, max))) }, (_, i) => Math.pow(10, i + 1))]
            .filter((v) => v <= max || v === 0)
            .map((v) => ({ f: scale(v) / top, label: summaryTokens(v) }))
        : [0, 0.25, 0.5, 0.75, 1].map((f) => ({ f, label: summaryTokens(f * max) }));
    const labelEvery = n > 40 ? 10 : (n > 20 ? 5 : 1);
    return React.createElement("svg", {
        className: "ps-summary-chart", viewBox: `0 0 ${W} ${H}`, role: "img",
        "aria-label": `Tokens per day, ${series.length} days${log ? ", log scale" : ""}`,
    },
        ticks.map((t) => React.createElement("g", { key: t.label + t.f },
            React.createElement("line", { x1: padL, x2: W, y1: padT + innerH - t.f * innerH, y2: padT + innerH - t.f * innerH, className: "ps-summary-chart__grid" }),
            React.createElement("text", { x: padL - 6, y: padT + innerH - t.f * innerH + 3, className: "ps-summary-chart__tick", textAnchor: "end" }, t.label))),
        series.map((d, i) => {
            const x = padL + i * slot + (slot - barW) / 2;
            // Stack bottom-up: uncached input, cache read, cache write,
            // output. The four add up to input + output — the day's total —
            // because the two cache parts are carved out of the input. Under
            // a log axis the stack is the log of the running total, so
            // segment heights stay honest to the whole bar.
            const cr = Math.min(d.input, d.cacheRead);
            const cw = Math.min(d.input - cr, d.cacheWrite);
            const cum1 = d.input - cr - cw; const cum2 = cum1 + cr; const cum3 = d.input; const cum4 = cum3 + d.output;
            const yb = padT + innerH;
            const y1 = padT + y(cum1); const y2 = padT + y(cum2); const y3 = padT + y(cum3); const y4 = padT + y(cum4);
            const title = `${d.day}: ${summaryTokens(d.total)} tokens · in ${summaryTokens(d.input)} (cache r ${summaryTokens(d.cacheRead)} · w ${summaryTokens(d.cacheWrite)}) · out ${summaryTokens(d.output)} · ${d.turns} chat turns · ${d.operations} operations · ${d.unknownUsageOperations} unknown usage`;
            return React.createElement("g", { key: d.day, className: "ps-summary-chart__bar" },
                React.createElement("title", null, title),
                React.createElement("rect", { x, y: y1, width: barW, height: Math.max(0, yb - y1), className: "is-in" }),
                React.createElement("rect", { x, y: y2, width: barW, height: Math.max(0, y1 - y2), className: "is-cache" }),
                React.createElement("rect", { x, y: y3, width: barW, height: Math.max(0, y2 - y3), className: "is-cache-w" }),
                React.createElement("rect", { x, y: y4, width: barW, height: Math.max(0, y3 - y4), className: "is-out" }),
                (i % labelEvery === 0 || i === n - 1)
                    ? React.createElement("text", { x: x + barW / 2, y: H - 6, className: "ps-summary-chart__day", textAnchor: "middle" }, d.day.slice(5))
                    : null);
        }));
}


function SummarySparkline({ values }) {
    const max = Math.max(0, ...values);
    // 90 days at 4px is a 450px column; narrower bars past a month.
    return React.createElement("span", {
        className: "ps-summary-spark", "aria-hidden": "true",
        style: { gridAutoColumns: values.length > 30 ? "2px" : "4px" },
    },
        values.map((v, i) => React.createElement("i", { key: i, style: { height: `${max > 0 ? Math.max(v > 0 ? 8 : 0, (v / max) * 100) : 0}%` } })));
}

function SummaryKpi({ label, w }) {
    return React.createElement("div", { className: "ps-summary-kpi" },
        React.createElement("div", { className: "ps-summary-kpi__label" }, label),
        React.createElement("div", { className: "ps-summary-kpi__value" }, summaryTokens(w.total)),
        // total = in + out; the cache pair is what the input was made of.
        React.createElement("div", { className: "ps-summary-kpi__split", title: "Total is input + output. Cache read and write are parts of the input, not additions to it." },
            React.createElement("span", null, React.createElement("i", { className: "ps-summary-dot is-in" }), "in ", summaryTokens(w.input)),
            React.createElement("span", null, React.createElement("i", { className: "ps-summary-dot is-cache" }), "cache r ", summaryTokens(w.cacheRead)),
            React.createElement("span", null, React.createElement("i", { className: "ps-summary-dot is-cache-w" }), "w ", summaryTokens(w.cacheWrite)),
            React.createElement("span", null, React.createElement("i", { className: "ps-summary-dot is-out" }), "out ", summaryTokens(w.output)),
            React.createElement("span", null, `· ${w.turns} chat turns`),
            React.createElement("span", { title: "Settled non-chat inference operations; unknown usage is included in this count" },
                `· ${w.operations} operations${w.unknownUsageOperations ? ` · ${w.unknownUsageOperations} unknown usage` : ""}`)));
}

function summaryViewDeps(state) {
    const s = state.budget?.summary || {};
    return [s.loading, s.error, s.fetchedAt, s.days, s.preset, (s.providers || []).join(","), (state.budget?.grid || []).length];
}

/**
 * The Cluster summary tab. Everything on it comes from ONE answer to
 * getProviderUsageSummary, so the KPIs, the chart and the model table can
 * never disagree about which usage rows were counted.
 */
export function ClusterSummaryPane({ controller }) {
    const deps = useControllerSelector(controller, summaryViewDeps, shallowEqualObject);
    const view = React.useMemo(() => selectUsageSummary(controller.getState()), [controller, deps]);
    React.useEffect(() => {
        if (!view.loaded && !view.loading && !view.error) controller.loadUsageSummary().catch(() => {});
    }, [controller]);

    const setRange = (days) => controller.setUsageSummaryFilter({ days }).catch(() => {});
    const setProviders = ({ preset, providers }) => controller.setUsageSummaryFilter({ preset, providers }).catch(() => {});
    const classes = view.classes.filter((c) => c.total > 0 || c.operations > 0);
    const rangeLabel = `last ${view.days} days`;

    return React.createElement("div", { className: `ps-summary${view.loading ? " is-loading" : ""}` },
        React.createElement("div", { className: "ps-summary__filters" },
            React.createElement(SummaryProviderPicker, { view, onChange: setProviders }),
            React.createElement("div", { className: "ps-budget-seg", role: "group", "aria-label": "Window" },
                SUMMARY_RANGES.map((days) => React.createElement("button", {
                    key: days, type: "button",
                    className: `ps-budget-seg__button${view.days === days ? " is-on" : ""}`,
                    "aria-pressed": view.days === days,
                    "aria-label": `Last ${days} days`,
                    onClick: () => setRange(days),
                }, `${days}d`))),
            React.createElement("span", { className: "ps-summary__scope" },
                view.scope === "cluster" ? "Whole cluster, system sessions included" : "Your own usage")),
        view.error ? React.createElement("div", { className: "ps-budget-empty is-error", role: "alert" },
            React.createElement("div", null, "The summary could not be read. "),
            React.createElement("div", { className: "ps-budget-sub" }, view.error)) : null,
        React.createElement("div", { className: "ps-summary__kpis" },
            React.createElement(SummaryKpi, { label: "Today (UTC)", w: view.windows.day }),
            React.createElement(SummaryKpi, { label: "Last 7 days", w: view.windows.week }),
            React.createElement(SummaryKpi, { label: "Last 30 days", w: view.windows.month })),
        React.createElement("div", { className: "ps-summary__card" },
            React.createElement("div", { className: "ps-summary__card-head" },
                React.createElement("b", null, "Tokens per day"),
                React.createElement("span", { className: "ps-summary__legend" },
                    React.createElement("span", { title: "Prompt tokens that were neither served from nor written to the cache" }, React.createElement("i", { className: "ps-summary-dot is-in" }), "input"),
                    React.createElement("span", { title: "The part of the input served from the cache" }, React.createElement("i", { className: "ps-summary-dot is-cache" }), "cache read"),
                    React.createElement("span", { title: "The part of the input written to the cache" }, React.createElement("i", { className: "ps-summary-dot is-cache-w" }), "cache write"),
                    React.createElement("span", null, React.createElement("i", { className: "ps-summary-dot is-out" }), "output")),
                React.createElement("span", { className: "ps-summary__muted" }, `${rangeLabel} · ${summaryTokens(view.windowTotal)} tokens`),
                null),
            view.windowTotal > 0 || view.loaded
                ? React.createElement(SummaryChart, { series: view.series })
                : null,
            classes.length > 1 || classes.some((c) => c.operations > 0) ? React.createElement("div", { className: "ps-summary__muted" },
                "By charge: ", classes.map((c, i) => `${i ? " · " : ""}${c.chargeClass} ${summaryTokens(c.total)}`
                    + `${c.operations ? ` · ${c.operations} operations${c.unknownUsageOperations ? ` (${c.unknownUsageOperations} unknown usage)` : ""}` : ""}`).join("")) : null),
        React.createElement("div", { className: "ps-summary__card" },
            React.createElement("div", { className: "ps-summary__card-head" },
                React.createElement("b", null, "By model"),
                React.createElement("span", { className: "ps-summary__muted" }, `${rangeLabel} · across providers, efforts and context tiers`)),
            view.models.length === 0
                ? React.createElement("div", { className: "ps-budget-empty" }, view.loaded ? "No token usage in this window." : (view.loading ? "Reading…" : ""))
                : React.createElement("div", { className: "ps-summary__table-wrap" },
                    React.createElement("table", { className: "ps-summary__table" },
                        React.createElement("thead", null, React.createElement("tr", null,
                            [["Model"], ["Turns"], ["Providers", "Distinct provider names in the ledger for this window — including providers since deleted"],
                                ["Input", "Prompt tokens, including what was served from and written to the cache"], ["Output"],
                                ["Cache read", "The part of Input served from the cache"], ["Cache write", "The part of Input written to the cache"],
                                ["Total", "Input + Output"], ["Operations", "Settled non-chat inference operations"],
                                ["Unknown", "Operations without complete provider usage"], ["Share"], ["Trend"]]
                                .map(([h, title]) => React.createElement("th", { key: h, title }, h)))),
                        React.createElement("tbody", null, view.models.map((m) => React.createElement("tr", { key: m.model },
                            React.createElement("td", { className: "is-model" }, m.model),
                            React.createElement("td", null, m.turns),
                            React.createElement("td", null, m.providers),
                            React.createElement("td", null, summaryTokens(m.input)),
                            React.createElement("td", null, summaryTokens(m.output)),
                            React.createElement("td", null, summaryTokens(m.cacheRead)),
                            React.createElement("td", null, summaryTokens(m.cacheWrite)),
                            React.createElement("td", { className: "is-total" }, summaryTokens(m.total)),
                            React.createElement("td", null, m.operations),
                            React.createElement("td", null, m.unknownUsageOperations),
                            React.createElement("td", { className: "is-share" },
                                React.createElement("i", { className: "ps-summary-share", style: { width: `${Math.max(1, Math.round(m.share * 100))}px` } }),
                                `${(m.share * 100).toFixed(m.share < 0.1 ? 1 : 0)}%`),
                            React.createElement("td", null, React.createElement(SummarySparkline, { values: m.sparkline })))))))));
}
