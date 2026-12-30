import React from "react";
import { formatCompactNumber, selectProviderTable } from "pilotswarm/ui-core";
import { BudgetSheet, SheetField } from "./budget-sheet.js";
import { AgentUsagePane, ClusterSummaryPane, ProviderDayChart, ProviderSystemSpend } from "./lazy-surfaces.js";
import { Segmented } from "./segmented.js";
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

// ── Providers & Budgets ─────────────────────────────────────────────────────
//
// One table. docs/proposals/providers-and-budgets-meters.md is the build spec:
// every provider the viewer can use, with what has been spent against what may
// be spent, for the day, the week and the month. Selecting a row expands its
// per-model limits and opens its day-by-day chart underneath.
//
// A cell is `used / quota`. A period with no limit shows ∞, and the figure
// beside it is still real usage — the meter runs whether or not anybody capped
// it.
//
// TWO PAIRS OF NUMBERS, AND THEY ARE NEVER MIXED. Unticked, every cell is the
// viewer's own spend against their share of the limit. Ticked, every cell is
// everyone's spend against the limit itself. The selector decides which pair a
// cell holds; the heading over the three columns says which one is on screen;
// nothing in this file recomputes either.
//
// Nothing here decides who may do what. Every change goes through the
// controller to the `cms_provider_*` procedures, the DATABASE refuses what the
// viewer may not do, and its refusal — already written for a person, and
// naming the remedy — is printed unchanged.
//
// The vocabulary is binding: provider, limit, allowance, hold, paused, period.
// Never pool, payer, grant, quota rule, or bind mode.

const BUDGET_PERIOD_OPTIONS = [
    { value: "day", label: "Daily" },
    { value: "week", label: "Weekly" },
    { value: "month", label: "Monthly" },
];
const BUDGET_PERIOD_TITLES = { day: "Daily", week: "Weekly", month: "Monthly" };

// Plain under 90%, amber to 100%, red over. Colour is never the only signal —
// the two numbers in the cell already say it — so this only tints the used
// figure and nothing depends on being able to see the tint.
const BUDGET_TONE_CLASS = { plain: "", amber: " warn", red: " over", idle: "" };

/** Parse "20,000,000" / "20M" / "20000000" to a whole number of tokens, or null. */
function parseTokenCount(raw) {
    const s = String(raw ?? "").trim().replace(/[,_\s]/g, "").toUpperCase();
    if (!s) return null;
    const m = /^(\d+(?:\.\d+)?)([KMB])?$/.exec(s);
    if (!m) return null;
    const mult = m[2] === "K" ? 1e3 : m[2] === "M" ? 1e6 : m[2] === "B" ? 1e9 : 1;
    // A whole number of tokens, as the field says. "1.5" used to round to 2 —
    // one of a bare decimal and "2.5M" is a typo and the other is meant, and
    // guessing between them is how a limit lands ten times off.
    if (!m[2] && /\./.test(m[1])) return null;
    const n = Math.round(Number(m[1]) * mult);
    // Above 2^53 a JS number stops being the integer that was typed, so the
    // value SAVED is not the value shown — and past bigint it fails deep in
    // the database as a bare "Internal server error". Refused here, where the
    // field can say so, exactly like 0 and a negative already are.
    if (!Number.isSafeInteger(n)) return null;
    return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * "resets in 2h 31m (00:00 UTC)".
 *
 * The clock is formatted ONCE, in the selector (formatUntilLabel), so every
 * reset on this surface is spelled the same way. This only puts the verb in
 * front of it. It used to be a second formatter here, which is how one instant
 * came to read three ways.
 */
function budgetResetPhrase(resetsLabel) {
    return resetsLabel ? `resets ${resetsLabel}` : "no reset recorded";
}

/** "3 sessions" / "1 session". */
/** Runtime catalogs name a pool; type catalogs name a provider template. */
function budgetModelsForProvider(models, provider, rawRows = []) {
    if (!provider?.name) return [];
    const choices = new Map();
    for (const model of models) {
        const matches = model.catalogKind === "runtime_provider"
            ? model.providerId === provider.name
            : model.catalogKind === "provider_type"
                ? model.providerId === provider.typeId
                : model.providerId === provider.name || model.providerId === provider.typeId;
        if (!matches) continue;
        const qualifiedName = `${provider.name}:${model.modelName}`;
        choices.set(qualifiedName, { qualifiedName, modelName: model.modelName });
    }
    // Existing caps remain editable even when the catalog is unavailable or a
    // model was retired. Never borrow a model reference from another pool.
    for (const row of rawRows) {
        if (row.providerName !== provider.name || row.rowKind !== "model"
            || !String(row.scope || "").startsWith(`${provider.name}:`)) continue;
        choices.set(row.scope, {
            qualifiedName: row.scope, modelName: row.scope.slice(provider.name.length + 1),
        });
    }
    return [...choices.values()];
}

/** listModels() is flat on the web transport and grouped on the direct one. */
function budgetNormalizeModels(raw) {
    const top = Array.isArray(raw)
        ? raw
        : (Array.isArray(raw?.providers) ? raw.providers : (Array.isArray(raw?.models) ? raw.models : []));
    const flat = top.flatMap((entry) => (
        Array.isArray(entry?.models)
            ? entry.models.map((model) => ({
                ...model, providerId: model.providerId || entry.providerId,
                catalogKind: model.catalogKind || entry.catalogKind,
            }))
            : [entry]
    ));
    return flat
        .filter((model) => model && (model.modelName || model.qualifiedName))
        .map((model) => ({
            modelName: model.modelName || String(model.qualifiedName).split(":").slice(1).join(":"),
            providerId: model.providerId || "",
            catalogKind: model.catalogKind || null,
        }));
}

/**
 * One cell: the used figure, then the quota beside it.
 *
 * The two halves are marked apart. Printed as one string they read as one
 * number, and "480.0K / 500.0K" is a fact about two.
 */
function budgetCellEl(cell) {
    // Nobody signed in: the used figure is UNKNOWN, and unknown is not zero.
    const tone = cell.known ? (BUDGET_TONE_CLASS[cell.tone] || "") : " idle";
    return React.createElement(React.Fragment, null,
        React.createElement("span", { className: `ps-budget-pct${tone}` }, cell.usedLabel),
        // The provider's limit is spent even though your share is not. Marked
        // in the cell, because a plain number here means "you may spend this"
        // and you may not.
        cell.providerExhausted
            ? React.createElement("span", { className: "ps-budget-blocked", title: "The provider's own limit is spent." }, " ⏻")
            : null,
        " ",
        React.createElement("span", {
            className: `ps-budget-q ps-budget-sub${cell.uncapped ? " is-inf" : ""}`,
        }, `/ ${cell.quotaLabel}`));
}

/**
 * The four parts of a period cell's used figure, in one cell of the split
 * row under a SELECTED provider or model row. A limit is on the total, so
 * the table's cell stays the one number a limit is about; this row says
 * what went into it, column by column.
 */
function budgetSplitCellEl(cell) {
    if (!cell.split) return React.createElement("span", { className: "ps-budget-split" }, "—");
    // Top row: the two parts that add up to the figure. Bottom row: what
    // the input was made of — served from the cache, written to it.
    const cacheTitle = "Parts of the input, not additions to it: the total is input + output.";
    return React.createElement("span", { className: "ps-budget-split" },
        React.createElement("span", null, "in ", formatCompactNumber(cell.split.input)),
        React.createElement("span", null, "out ", formatCompactNumber(cell.split.output)),
        React.createElement("span", { title: cacheTitle }, "cache r ", formatCompactNumber(cell.split.cacheRead)),
        React.createElement("span", { title: cacheTitle }, "w ", formatCompactNumber(cell.split.cacheWrite)));
}

/** What a cell says on hover: the period, its reset, whether it is capped, and what the figure is made of. */
function budgetCellTitle(row, column, cell) {
    const who = row.kind === "model" ? `${row.providerName} · ${row.label}` : row.providerName;
    const cap = cell.uncapped
        ? "no limit for this period"
        : `${cell.usedLabel} of ${cell.quotaLabel}${cell.pct == null ? "" : ` (${cell.pct}%)`}`;
    // Your share can have room while the limit it is a share OF is spent, and
    // then nothing runs. The tint alone would not say which of the two it is.
    const blocked = cell.providerExhausted
        ? " The provider's own limit for this period is spent, so nothing runs against it whatever your share says."
        : "";
    const split = cell.splitText ? ` Made of ${cell.splitText}.` : "";
    return `${who} · ${column.label} — ${cap}. It ${budgetResetPhrase(cell.resetsLabel)}.${blocked}${split}`;
}

/**
 * The table, and the tick that decides which pair of numbers is in it.
 *
 * Rows arrive in draw order — shared providers, then the viewer's own, each
 * followed by its model rows while it is selected. They are not sorted here: a
 * sort would move a model row out from under the provider it belongs to.
 */
function ProviderTable({ controller, view, defaults = null }) {
    const select = React.useCallback((name, scope = "*") => {
        controller.selectBudgetProvider(name, scope).catch(() => {});
    }, [controller]);

    const nameCell = (row) => {
        if (row.kind === "model") {
            // Selectable in its own right: usage and any limit belong to this
            // model, so the chart follows it.
            return React.createElement("td", { className: "ps-budget-grid-name is-model" },
                React.createElement("button", {
                    type: "button", className: "ps-budget-grid-pick",
                    "aria-pressed": row.selected ? "true" : "false",
                    onClick: () => select(row.providerName, row.scope),
                },
                React.createElement("span", { className: "ps-budget-grid-mname" }, row.label),
                React.createElement("span", { className: "ps-budget-sub" }, " · model")));
        }
        return React.createElement("td", { className: "ps-budget-grid-name" },
            // ONE control for the whole cell. Selecting a provider and
            // expanding its per-model limits are the same act, so they are the
            // same button rather than two that do the same thing.
            React.createElement("button", {
                type: "button", className: "ps-budget-grid-pick",
                "aria-pressed": row.selected ? "true" : "false",
                "aria-expanded": row.modelRowCount > 0 ? (row.expanded ? "true" : "false") : undefined,
                onClick: () => select(row.providerName),
            },
            React.createElement("span", { className: "ps-budget-grid-pname" }, row.label),
            // Whose it is, for a provider that has an owner. Beside the name
            // rather than in the chip: the chip says WHAT kind of provider it
            // is, and this says whose — two different facts.
            row.ownerLabel
                ? React.createElement("span", { className: "ps-budget-grid-owner" }, `(${row.ownerLabel})`)
                : null,
            // The class, named. Shared and User look different because they
            // behave differently: one is everyone's and an administrator's to
            // change, the other is a single person's.
            row.classLabel
                ? React.createElement("span", {
                    className: `ps-budget-chip is-${row.class}`,
                    title: row.class === "shared"
                        ? "Shared: anyone may spend from it. An administrator manages its limits."
                        : (row.ownedByMe === false
                            ? "A user provider belonging to another user."
                            : "Your own provider. Only you see it or spend from it."),
                }, row.classLabel)
                : null,
            defaults?.mine?.provider === row.providerName
                ? React.createElement("span", { className: "ps-budget-chip" }, "my default")
                : null,
            defaults?.cluster?.provider === row.providerName
                ? React.createElement("span", { className: "ps-budget-chip" }, "cluster default")
                : null,
            defaults?.system?.provider === row.providerName
                ? React.createElement("span", { className: "ps-budget-chip" }, "system default")
                : null,
            // Not a class mark: a hold stops every turn against this provider
            // right now, and a screen that hides that is lying about the row.
            row.hold
                ? React.createElement("span", {
                    className: "ps-budget-chip is-hold", title: `It ${row.hold.label}.`,
                }, "on hold")
                : null,
            // A fact about how the TOTAL is divided, so it appears only where
            // the total is on screen.
            row.allowanceLabel
                ? React.createElement("span", { className: "ps-budget-grid-allow" }, row.allowanceLabel)
                : null,
            row.expandLabel
                ? React.createElement("span", { className: "ps-budget-grid-teaser" }, row.expandLabel)
                : null));
    };

    const bodyRow = (row) => React.createElement("tr", {
        key: row.key,
        className: `ps-budget-grid-row${row.kind === "model" ? " is-model" : ""}${row.selected ? " is-on" : ""}`,
        // The numbers are part of the row too. A click that started on the name
        // button is already handled there, so it is let through rather than
        // toggling the selection twice.
        onClick: (event) => {
            if (event.target?.closest?.("button")) return;
            select(row.providerName, row.kind === "model" ? row.scope : "*");
        },
    },
    nameCell(row),
    view.columns.map((column) => React.createElement("td", {
        key: column.id, className: "ps-budget-grid-num",
        // On a phone the column headings are gone and each number prints its
        // own period from this. It comes from the column rather than from the
        // stylesheet counting cells, so the two cannot drift apart.
        "data-period": column.label,
        title: budgetCellTitle(row, column, row.cells[column.id]),
    }, budgetCellEl(row.cells[column.id]))));

    // Under a selected row: what each of its three figures is made of.
    const splitRow = (row) => React.createElement("tr", {
        key: `${row.key}:split`,
        className: `ps-budget-grid-split${row.kind === "model" ? " is-model" : ""}`,
        "aria-label": `What ${row.kind === "model" ? row.label : row.providerName} spent, by kind of token`,
    },
    // Empty on purpose: the name column keeps the split cells under their
    // period columns; the numbers explain themselves.
    React.createElement("td", { className: "ps-budget-grid-split-name" }),
    view.columns.map((column) => React.createElement("td", {
        key: column.id, className: "ps-budget-grid-num is-split", "data-period": column.label,
    }, budgetSplitCellEl(row.cells[column.id]))));

    return React.createElement(React.Fragment, null,
        React.createElement("div", { className: "ps-budget-table-head" },
            React.createElement("span", { className: "ps-budget-label" },
                `Providers${view.providerCount > 0 ? ` · ${view.providerCount}` : ""}`),
            React.createElement("label", { className: "ps-budget-toggle" },
                React.createElement("input", {
                    type: "checkbox", checked: view.overall,
                    onChange: () => controller.setBudgetOverall(),
                }),
                React.createElement("span", null, view.overallLabel))),
        // A namespace that really is empty, reported only after a read that
        // SUCCEEDED. A failed read is handled above this component.
        view.empty
            ? React.createElement("div", { className: "ps-budget-empty" },
                "No provider exists yet. Add one in Admin Console → Model Providers to start spending.")
            : React.createElement("table", { className: "ps-budget-grid" },
                React.createElement("thead", null,
                    React.createElement("tr", null,
                        React.createElement("th", {
                            className: "ps-budget-grid-h is-name", rowSpan: 2, scope: "col",
                        }, "Provider"),
                        // Which pair of numbers the three columns hold. It is
                        // the heading, not a footnote, because every figure
                        // under it means something different when the tick
                        // changes.
                        React.createElement("th", {
                            className: "ps-budget-grid-h is-span", colSpan: 3, scope: "colgroup",
                        }, view.usageHeading)),
                    React.createElement("tr", null,
                        view.columns.map((column) => React.createElement("th", {
                            key: column.id, className: "ps-budget-grid-h is-num", scope: "col",
                        }, column.label)))),
                // A selected row is followed by its split row.
                React.createElement("tbody", null, view.rows.flatMap((row) => (row.selected ? [bodyRow(row), splitRow(row)] : [bodyRow(row)])))));
}

/**
 * Everything one provider can be changed to: its limits, its allowance, its
 * hold, and whether it is a default.
 *
 * One sheet, because they are all edits to the row that is already named at the
 * top of it. Each section states what saving will do before the confirm is
 * reachable.
 */
function EditProviderSheet({
    row, rawRows, models, modelsLoading, modelsError, onRetryModels, isAdmin, busy, error, onCancel, onRun,
    initialPeriod = "day", initialScope = "*",
}) {
    const shared = row.class === "shared";
    // A limit is a CHANGE, and the database refuses it from anyone who is not
    // an admin on a shared provider or the owner of a personal one. Offering
    // the section anyway meant filling in a form, pressing the button and
    // only then being told — so it is gated the way Allowance and Hold
    // already were.
    const mayManage = row.manageable === true;
    const sections = [
        ...(mayManage ? [{ value: "limit", label: "Limits" }] : []),
        ...(mayManage && isAdmin && shared ? [{ value: "allowance", label: "Allowance" }] : []),
        ...(mayManage && isAdmin ? [{ value: "hold", label: "Hold" }] : []),
    ];
    const [section, setSection] = React.useState("limit");

    // ── the limit being edited ─────────────────────────────────────────
    // Opened on the row the reader was standing on: a per-model limit row
    // means they were looking at THAT limit, and landing them on "Daily · all
    // models" makes them re-find it.
    const [period, setPeriod] = React.useState(initialPeriod);
    const [scopeKind, setScopeKind] = React.useState(initialScope === "*" ? "all" : "model");
    const [model, setModel] = React.useState(initialScope === "*" ? "" : initialScope);
    const [tokens, setTokens] = React.useState("");
    React.useEffect(() => {
        if (!model && models[0]) setModel(models[0].qualifiedName);
    }, [models, model]);

    const providerRaw = rawRows.find((raw) => raw.providerName === row.providerName && raw.rowKind !== "model") || null;
    const chosenModel = scopeKind === "model" ? (model || models[0]?.qualifiedName || "") : null;
    const targetRaw = scopeKind === "model"
        ? rawRows.find((raw) => raw.providerName === row.providerName && raw.rowKind === "model" && raw.scope === chosenModel) || null
        : providerRaw;
    // These are the PROVIDER's figures, never the viewer's share: a limit caps
    // everyone, so the sentence about it has to be about everyone.
    const targetCell = targetRaw?.periods?.[period] || null;
    const existingTokens = targetCell?.quotaTokens ?? null;
    // NULL is "not known", and it is not zero. A model row exists in the grid
    // only once that model HAS a limit, so the first limit on a model had no
    // row to read and reported 0 spent — which withheld the "this blocks now"
    // warning at exactly the moment it mattered and paused people who had
    // been told the period was empty.
    const spentTokens = targetRaw ? (Number(targetCell?.usedTokens) || 0) : null;
    const spendKnown = spentTokens != null;
    const resetsLabel = row.cells[period]?.resetsLabel || null;
    const periodLabel = BUDGET_PERIOD_TITLES[period] || period;
    const scopeLabel = chosenModel || "all models";

    // The field follows the (period, scope) being pointed at, so it always
    // shows the limit that is actually there rather than the last one typed.
    React.useEffect(() => {
        setTokens(existingTokens == null ? "" : Number(existingTokens).toLocaleString("en-US"));
    }, [existingTokens, period, chosenModel]);

    const parsed = parseTokenCount(tokens);
    const limitValid = Boolean(parsed) && (scopeKind !== "model" || Boolean(chosenModel));
    const replaces = existingTokens != null;
    // An allowance divides every limit, so what actually stops a person is
    // their SHARE of the new number, not the number. Comparing against the
    // raw limit said "nobody is blocked" while saving paused everyone whose
    // own spend was already past their slice of it.
    const allowancePctNow = Number.isFinite(row.allowancePct) ? row.allowancePct : 100;
    const newCeiling = parsed == null || allowancePctNow >= 100
        ? parsed
        : Math.max(1, Math.floor((parsed * allowancePctNow) / 100));
    const yourSpent = Number(targetCell?.yourUsedTokens);
    const wouldPause = spendKnown && parsed !== null && spentTokens >= parsed;
    const wouldPauseSomeone = !wouldPause && parsed !== null && newCeiling !== parsed
        && Number.isFinite(yourSpent) && yourSpent >= newCeiling;

    // ── the allowance ──────────────────────────────────────────────────
    const currentPct = Number.isFinite(row.allowancePct) ? row.allowancePct : 100;
    const [pctRaw, setPctRaw] = React.useState(String(currentPct));
    const pct = Number(String(pctRaw).trim());
    const pctValid = Number.isFinite(pct) && pct >= 1 && pct <= 100 && Math.floor(pct) === pct;
    const providerLimits = ["day", "week", "month"]
        .map((id) => ({ id, label: BUDGET_PERIOD_TITLES[id], tokens: providerRaw?.periods?.[id]?.quotaTokens ?? null }))
        .filter((entry) => entry.tokens != null);

    // ── the hold ───────────────────────────────────────────────────────
    const held = Boolean(row.hold);
    const [holdMode, setHoldMode] = React.useState(held ? "release" : "forever");
    const [until, setUntil] = React.useState("");
    // A datetime-local value is wall-clock with no zone. Read it as local time
    // and send the instant, so a hold set for 18:00 ends at the reader's 18:00.
    const untilIso = (() => {
        if (holdMode !== "until" || !until) return null;
        const at = new Date(until);
        return Number.isNaN(at.getTime()) ? null : at.toISOString();
    })();
    // An instant that has already passed stops nothing. The server accepts it
    // and stores it, so nothing downstream catches it — and the screen then
    // confirmed in words that the provider was stopped when it was not.
    const untilIsPast = Boolean(untilIso) && Date.parse(untilIso) <= Date.now();
    const holdValid = holdMode !== "until" || (Boolean(untilIso) && !untilIsPast);
    const holdHint = holdMode !== "until" ? null
        : untilIsPast ? "That time has already passed. A hold has to end in the future."
            : (until && !untilIso ? "That is not a time this can read." : null);

    const titles = { limit: "Limits", allowance: "Allowance", hold: "Hold" };
    const confirms = {
        limit: replaces ? "Replace limit" : "Save limit",
        allowance: "Save allowance",
        hold: holdMode === "release" ? "Release hold" : "Place hold",
    };
    const foots = {
        limit: "Limits are enforced.",
        allowance: "Applies to everyone.",
        hold: "Stops new turns.",
    };
    const valid = section === "limit" ? limitValid
        : section === "allowance" ? pctValid
            : section === "hold" ? holdValid : true;

    const submit = () => {
        if (section === "limit") {
            if (limitValid) onRun("limit", { period, model: chosenModel, tokens: parsed });
        } else if (section === "allowance") {
            if (pctValid) onRun("allowance", { pct });
        } else if (section === "hold") {
            onRun("hold", holdMode === "release"
                ? { release: true, untilUtc: null }
                : { release: false, untilUtc: untilIso });
        }
    };

    const limitBody = React.createElement(React.Fragment, null,
        React.createElement(SheetField, {
            label: "Time period",
            hint: "One limit per period and scope.",
        },
        React.createElement(Segmented, {
            value: period, onChange: setPeriod, options: BUDGET_PERIOD_OPTIONS, label: "Time period",
        })),
        React.createElement(SheetField, { label: "Applies to" },
            React.createElement(Segmented, {
                value: scopeKind, onChange: setScopeKind, label: "Applies to",
                options: [{ value: "all", label: "all models" }, { value: "model", label: "one model" }],
            }),
            scopeKind === "model" ? React.createElement("select", {
                className: "ps-budget-input", "aria-label": "Model this limit applies to",
                value: model, onChange: (event) => setModel(event.target.value),
            }, models.length === 0
                ? React.createElement("option", { value: "" }, modelsLoading ? "Loading models…" : modelsError ? "Model catalog unavailable" : "No models listed for this provider")
                : models.map((option) => React.createElement("option", {
                    key: option.qualifiedName, value: option.qualifiedName,
                }, option.qualifiedName))) : null,
            modelsError ? React.createElement("div", { className: "ps-budget-note is-warn", role: "status" },
                "Could not load the model catalog. Existing model limits remain editable. ",
                React.createElement("button", { type: "button", onClick: onRetryModels, disabled: modelsLoading }, "Retry")) : null),
        React.createElement(SheetField, {
            label: "Tokens",
            hint: parsed
                ? `= ${parsed.toLocaleString("en-US")} tokens.`
                : tokens.trim()
                    ? "A whole number of tokens: 20,000,000 or 20M."
                    : "Remove the limit to uncap.",
        },
        React.createElement("input", {
            className: `ps-budget-input${tokens && !parsed ? " is-invalid" : ""}`, value: tokens,
            "aria-label": "Tokens",
            // No inputMode="numeric": the field accepts "20M", and a numeric
            // keypad cannot type the M.
            placeholder: "20,000,000  or  20M",
            onChange: (event) => setTokens(event.target.value),
            onKeyDown: (event) => { if (event.key === "Enter") submit(); },
        })),
        // What this period has already spent, said out loud rather than alluded
        // to. It is the provider's own figure — the one the limit measures.
        React.createElement("div", { className: "ps-budget-consequences" },
            React.createElement("div", null,
                `${periodLabel} · ${scopeLabel} — `,
                spendKnown
                    ? React.createElement(React.Fragment, null,
                        React.createElement("strong", null, `${spentTokens.toLocaleString("en-US")} tokens`),
                        shared ? " spent by users this period." : " spent this period.")
                    // Said plainly rather than guessed at zero: this period may
                    // already be spent past the number about to be saved.
                    : React.createElement(React.Fragment, null,
                        React.createElement("strong", null, "not measured yet"),
                        ". Current spend will count.")),
            resetsLabel ? React.createElement("div", { className: "ps-budget-sub" },
                `Resets ${resetsLabel}.`) : null),
        replaces ? React.createElement("div", { className: "ps-budget-note is-warn" },
            `Replaces the existing ${formatCompactNumber(existingTokens)} token limit.`) : null,
        React.createElement("div", { className: `ps-budget-note${wouldPause || wouldPauseSomeone ? " is-warn" : ""}` },
            "Current spend counts. Saving does not reset usage.",
            wouldPause
                ? ` ${spentTokens.toLocaleString("en-US")} already meets ${parsed.toLocaleString("en-US")}, so sessions on ${row.providerName} pause on their next turn${resetsLabel ? ` — until this period ${budgetResetPhrase(resetsLabel)}` : ""}.`
                : wouldPauseSomeone
                    // The provider has room and a PERSON does not. With an
                    // allowance that is the common case, and the limit alone
                    // never showed it.
                    ? ` At ${allowancePctNow}% each that is ${newCeiling.toLocaleString("en-US")} per person, which you have already spent — so sessions pause on their next turn${resetsLabel ? ` — until this period ${budgetResetPhrase(resetsLabel)}` : ""}.`
                    : ""),
        replaces ? React.createElement("div", null,
            React.createElement("button", {
                type: "button", className: "ps-mini-button is-danger", disabled: busy,
                onClick: () => onRun("removeLimit", { period, model: chosenModel }),
            }, `Remove the ${periodLabel} · ${scopeLabel} limit`),
            React.createElement("div", { className: "ps-budget-note" },
                "Usage history is kept.")) : null);

    const allowanceBody = React.createElement(React.Fragment, null,
        React.createElement(SheetField, {
            label: "Share per person",
            hint: pctValid
                ? (pct >= 100
                    ? "100% removes the per-person ceiling."
                    : `Each person may use up to ${pct}% of each limit, per period.`)
                : "A whole number from 1 to 100.",
        },
        React.createElement("input", {
            className: `ps-budget-input${pctRaw && !pctValid ? " is-invalid" : ""}`, value: pctRaw,
            // Its own name. A group label is not reliably announced when focus
            // lands straight on the field, and "edit text, blank" is not a field.
            "aria-label": "Share per person, as a percentage",
            inputMode: "numeric", placeholder: "20",
            onChange: (event) => setPctRaw(event.target.value),
            onKeyDown: (event) => { if (event.key === "Enter" && pctValid) submit(); },
        })),
        React.createElement("div", { className: "ps-budget-consequences" },
            providerLimits.length === 0
                ? React.createElement("div", { className: "ps-budget-note is-warn" },
                    "No limits yet. The allowance applies when one is added.")
                : React.createElement(React.Fragment, null,
                    providerLimits.map((entry) => React.createElement("div", { key: entry.id },
                        `${entry.label} · ${formatCompactNumber(entry.tokens)} → `,
                        React.createElement("strong", null,
                            pctValid ? `${formatCompactNumber(Math.floor(entry.tokens * pct / 100))} per person` : "—"))),
                    React.createElement("div", { className: "ps-budget-note" },
                        "The provider limit still caps total spend.")),
            pctValid && pct < currentPct ? React.createElement("div", { className: "ps-budget-note is-warn" },
                "Users already past the new ceiling pause on their next turn.") : null));

    const holdBody = React.createElement(React.Fragment, null,
        React.createElement(SheetField, { label: "What to do" },
            React.createElement(Segmented, {
                value: holdMode, onChange: setHoldMode, label: "What to do",
                options: [
                    ...(held ? [{ value: "release", label: "release it" }] : []),
                    { value: "forever", label: "hold until released" },
                    { value: "until", label: "hold until a time" },
                ],
            })),
        holdMode === "until" ? React.createElement(SheetField, {
            label: "Ends at",
            hint: holdHint || "Sessions resume at this time.",
        },
        React.createElement("input", {
            className: `ps-budget-input${until && !holdValid ? " is-invalid" : ""}`,
            "aria-label": "The hold ends at",
            type: "datetime-local", value: until,
            onChange: (event) => setUntil(event.target.value),
        })) : null,
        held ? React.createElement("div", { className: "ps-budget-consequences" },
            React.createElement("div", null, `This provider is on hold: it ${row.hold.label}.`)) : null,
        React.createElement("div", { className: `ps-budget-note${holdMode === "release" ? "" : " is-warn"}` },
            holdMode === "release"
                ? `Releasing wakes every session waiting on ${row.providerName}. A session still over a limit stays paused for that reason instead.`
                : `Every session on ${row.providerName} pauses on its next turn. Messages sent to them are kept and answered when the hold lifts.`));

    return React.createElement(BudgetSheet, {
        title: titles[section], subtitle: `${row.providerName}${shared ? " · shared" : ""}`,
        confirmLabel: confirms[section] || "",
        danger: section === "hold" && holdMode === "release",
        busy, disabled: !valid, error, onCancel,
        onConfirm: confirms[section] ? submit : null,
        cancelLabel: confirms[section] ? "Cancel" : "Done",
        footNote: foots[section],
    },
    sections.length > 1 ? React.createElement(SheetField, { label: "What to change" },
        React.createElement(Segmented, {
            value: section, onChange: setSection, options: sections, label: "What to change",
        })) : null,
    section === "limit" ? limitBody : null,
    section === "allowance" ? allowanceBody : null,
    section === "hold" ? holdBody : null);
}

/**
 * What the surface needs out of the store. selectProviderTable builds fresh
 * arrays on every call, so subscribing to it directly would re-render on every
 * unrelated dispatch — and a streaming session dispatches per token. These are
 * the raw references it actually reads, compared by identity.
 */
function budgetViewDeps(state) {
    const budget = state.budget || {};
    return [
        Boolean(state.ui?.budgetOpen), budget.loading, budget.refreshing, budget.loaded,
        budget.error, budget.grid, budget.paused, budget.overall, budget.selectedProvider,
        budget.selectedScope, budget.missingProvider, budget.series,
        budget.tab, budget.summary,
        state.auth?.authorization?.role, state.admin?.profile,
    ];
}



/**
 * The whole surface: a head, one table, and the selected provider's days.
 *
 * No device prop: the stylesheet reflows the table into cards on its own, so
 * there is nothing here for a phone to decide.
 */
/** `IconButton` and `manageIcon` come from the toolbar in web-app.js. */
export function ProviderBudgetView({ controller, IconButton, manageIcon }) {
    const deps = useControllerSelector(controller, budgetViewDeps, shallowEqualObject);
    const view = React.useMemo(() => selectProviderTable(controller.getState()), [controller, deps]);
    // The grid as the server sent it. The sheets need the PROVIDER's own
    // figures — a limit caps everyone — and the table's cells hold whichever
    // pair the tick is showing, which is the viewer's own half the time.
    const rawRows = React.useMemo(() => controller.getState().budget?.grid || [], [controller, deps]);

    // What the sheets need and the table does not: which type each provider is
    // an instance of, and what the two defaults currently name. Read once, and
    // a failure is not fatal — the controls that need it say they have nothing
    // to offer.
    const [models, setModels] = React.useState([]);
    const [modelsLoading, setModelsLoading] = React.useState(true);
    const [modelsError, setModelsError] = React.useState(false);
    const [modelsRequest, setModelsRequest] = React.useState(0);
    const [providerTypes, setProviderTypes] = React.useState(new Map());
    const [defaults, setDefaults] = React.useState(null);
    const readDefaults = React.useCallback(() => {
        if (typeof controller.transport.getDefaults !== "function") return;
        Promise.resolve(controller.transport.getDefaults())
            .then((rows) => setDefaults(rows || null))
            .catch(() => {});
    }, [controller]);
    React.useEffect(() => {
        let live = true;
        setModelsLoading(true);
        Promise.resolve().then(() => {
            if (typeof controller.transport.listModels !== "function") throw new Error("Model catalog unavailable");
            return controller.transport.listModels();
        }).then((rows) => {
            if (live) { setModels(budgetNormalizeModels(rows)); setModelsError(false); }
        }).catch(() => { if (live) setModelsError(true); })
            .finally(() => { if (live) setModelsLoading(false); });
        if (typeof controller.transport.listProviders === "function") {
            Promise.resolve(controller.transport.listProviders())
                .then((rows) => {
                    if (!live) return;
                    const map = new Map();
                    for (const provider of (rows?.providers || [])) map.set(provider.name, provider.typeId || "");
                    setProviderTypes(map);
                })
                .catch(() => {});
        }
        readDefaults();
        return () => { live = false; };
    }, [controller, readDefaults, modelsRequest]);

    // Opened by the toolbar, which loads it. Mounting with nothing behind it —
    // a restored state, a second mount — reads once rather than showing zeros.
    React.useEffect(() => {
        const budget = controller.getState().budget || {};
        if (!budget.loaded && !budget.loading && !budget.error) {
            controller.loadProviderTable().catch(() => {});
        }
    }, [controller]);

    // Limits reset, administrators raise them, sessions resume — and nothing
    // here would notice.
    React.useEffect(() => {
        const id = setInterval(() => { controller.refreshProviderTable().catch(() => {}); }, 60_000);
        return () => clearInterval(id);
    }, [controller]);

    // Escape closes the surface — the key every full-screen thing in this app
    // answers to. Not while a <select> or an input has focus, not under a
    // modal, and not while a sheet is open: Escape belongs to whatever is
    // nearest the person.
    React.useEffect(() => {
        const onKey = (event) => {
            if (event.key !== "Escape") return;
            const target = event.target;
            const tag = target && target.tagName;
            if (tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA") return;
            if (controller.getState().ui.modal) return;
            if (document.querySelector(".ps-budget-sheet")) return;
            event.preventDefault();
            event.stopPropagation();
            controller.closeBudget();
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [controller]);

    // ── the sheets ─────────────────────────────────────────────────────
    const [sheet, setSheet] = React.useState(null);
    const [sheetBusy, setSheetBusy] = React.useState(false);
    const [sheetError, setSheetError] = React.useState(null);
    // The control the sheet was opened FROM. A sheet that closes without
    // handing focus back drops it on <body>, and the next Tab restarts at the
    // top of the document — nineteen presses from where the person was.
    const openerRef = React.useRef(null);
    const openSheet = (spec) => {
        openerRef.current = typeof document !== "undefined" ? document.activeElement : null;
        setSheetError(null); setSheetBusy(false); setSheet(spec);
    };
    const closeSheet = React.useCallback(() => {
        setSheet(null); setSheetError(null); setSheetBusy(false);
        const opener = openerRef.current;
        openerRef.current = null;
        // A control the change itself removed (Delete) is skipped rather than
        // focused into a detached node.
        if (opener && typeof opener.focus === "function" && document.contains(opener)) {
            opener.focus();
        }
    }, []);
    // Every change comes back as {ok, error, code, result} — nothing throws. A
    // refusal stays in the sheet, in the server's own words, because they name
    // the remedy and nothing this file could invent would.
    const runChange = async (run, { keepOpen = false, onDone = null } = {}) => {
        setSheetBusy(true);
        setSheetError(null);
        const outcome = await run();
        setSheetBusy(false);
        if (!outcome || outcome.ok !== true) {
            setSheetError(outcome?.error || "The change was refused.");
            return;
        }
        if (!keepOpen) closeSheet();
        if (onDone) onDone(outcome.result || null);
    };
    const say = (text) => controller.dispatch({ type: "ui/status", text });

    const selected = view.selected;
    // Edit and Remove are about the PROVIDER even while one of its model rows
    // is the row being read: a limit is edited on the provider, and there is
    // no such thing as deleting a model.
    const selectedProvider = view.selectedProviderRow;
    const modelsForSelected = selected
        ? budgetModelsForProvider(models, {
            name: selected.providerName, typeId: providerTypes.get(selected.providerName) || "",
        }, rawRows)
        : [];

    let sheetEl = null;
    if (sheet?.kind === "edit" && selectedProvider) {
        sheetEl = React.createElement(EditProviderSheet, {
            row: selectedProvider, rawRows, models: modelsForSelected, isAdmin: view.isAdmin,
            modelsLoading, modelsError, onRetryModels: () => setModelsRequest((value) => value + 1),
            // MAJOR 17: the sheet opens on the limit the reader was standing
            // on, rather than always on Daily / all models.
            initialPeriod: sheet.period || "day",
            initialScope: sheet.scope || "*",
            busy: sheetBusy, error: sheetError, onCancel: closeSheet,
            onRun: (kind, payload) => {
                const name = selected.providerName;
                if (kind === "limit") {
                    return runChange(() => controller.setProviderLimit({ provider: name, ...payload }), {
                        onDone: (result) => {
                            const seeded = Number(result?.seededTokens) || 0;
                            say(seeded > 0
                                ? `Limit saved. This period had already spent ${formatCompactNumber(seeded)} tokens, and they count against it.`
                                : "Limit saved. This period has spent nothing against it yet.");
                        },
                    });
                }
                if (kind === "removeLimit") {
                    return runChange(() => controller.removeProviderLimit({ provider: name, ...payload }), {
                        onDone: () => say(`That period no longer caps ${name}.`),
                    });
                }
                if (kind === "allowance") {
                    return runChange(() => controller.setProviderAllowance({ provider: name, pct: payload.pct }), {
                        onDone: () => say(payload.pct >= 100
                            ? `Everyone shares the whole of ${name} again.`
                            : `Each person may now use up to ${payload.pct}% of each of ${name}'s limits.`),
                    });
                }
                if (kind === "hold") {
                    return runChange(() => controller.setProviderHold({ provider: name, ...payload }), {
                        // Reported from what the row says AFTER the read, not
                        // from what was sent: a hold that is not live must
                        // never be confirmed as one.
                        onDone: () => {
                            if (payload.release) {
                                say(`The hold on ${name} is released. Sessions waiting on it wake up.`);
                                return;
                            }
                            // From the STATE, which the change already
                            // re-read — `view` here is the render that opened
                            // the sheet and predates the write.
                            const raw = (controller.getState().budget?.grid || []).find(
                                (r) => r.providerName === name && r.rowKind !== "model");
                            const live = raw?.holdIndefinite === true
                                || (raw?.holdUntilUtc ? Date.parse(raw.holdUntilUtc) > Date.now() : false);
                            say(live
                                ? `${name} is on hold. No new turn runs against it until it is released.`
                                : `${name} is NOT on hold: the time given has already passed.`);
                        },
                    });
                }
                return undefined;
            },
        });
    }

    // ── the head ───────────────────────────────────────────────────────
    const head = React.createElement("div", { className: "ps-budget-head" },
        React.createElement("div", { className: "ps-budget-headline" },
            React.createElement("span", { className: "ps-budget-coin", "aria-hidden": "true" }, "◎"),
            React.createElement("h2", { className: "ps-budget-h" }, "Providers & Budgets"),
            React.createElement("span", { className: "ps-budget-sub" }, "Usage and limits")),
        // Refresh only. Leaving (to the workspace, or to the admin console)
        // is the toolbar's Mode cluster; a ✕ and a gear here were second,
        // unlabelled copies of buttons already on screen. Esc still closes.
        React.createElement("div", { className: "ps-budget-head-actions" },
            React.createElement(IconButton, {
                icon: "↻",
                label: "Refresh providers and budgets",
                className: "ps-mini-button",
                disabled: view.loading || view.refreshing,
                onClick: () => controller.refreshProviderTable().catch(() => {}),
            })));

    // A read that FAILED is never dressed up as an empty one: "no providers"
    // and "we could not find out" are different facts, and only one of them is
    // safe to act on.
    let body;
    if (view.failed) {
        body = React.createElement("div", { className: "ps-budget-empty is-error", role: "alert" },
            React.createElement("div", null, "Providers and budgets could not be read. ",
                React.createElement("button", {
                    type: "button", className: "ps-budget-link",
                    onClick: () => controller.loadProviderTable().catch(() => {}),
                }, "Try again")),
            React.createElement("div", { className: "ps-budget-sub" }, view.error));
    } else if (view.loading && !view.loaded) {
        body = React.createElement("div", { className: "ps-budget-empty" }, "Reading providers and budgets…");
    } else {
        body = React.createElement(React.Fragment, null,
            // Numbers are still on screen but the last read failed. Say they
            // are old rather than passing them off as current.
            view.stale ? React.createElement("div", { className: "ps-budget-empty is-error", role: "alert" },
                React.createElement("div", null, "These figures are from an earlier read. The most recent read failed."),
                React.createElement("div", { className: "ps-budget-sub" }, view.error)) : null,
            // One line, not a band. WHY a particular session is stopped is said
            // on the session itself, which is where the remedy is; this only
            // answers "is anything waiting right now".
            view.paused.count > 0 ? React.createElement("div", {
                className: `ps-budget-waiting${view.paused.stale ? " is-stale" : ""}`, role: "status",
            },
            view.paused.sentence,
            " ",
            view.paused.provider ? React.createElement("button", {
                type: "button", className: "ps-budget-link",
                onClick: () => {
                    // The link OPENS the row; it does not toggle it shut when
                    // the reader is already standing on it.
                    if (view.selectedProvider === view.paused.provider) return;
                    controller.selectBudgetProvider(view.paused.provider).catch(() => {});
                },
            }, `Open ${view.paused.provider}`) : null,
            // The numbers above were read fine; THIS line is the old one.
            view.paused.stale ? React.createElement("span", { className: "ps-budget-sub" },
                " This line is from an earlier read — the last one failed.") : null) : null,
            // The waiting list failed and there is nothing behind it, so there
            // is no line to mark. Say the read failed rather than nothing.
            view.paused.count === 0 && view.paused.error ? React.createElement("div", {
                className: "ps-budget-waiting is-stale", role: "status",
            }, "The list of waiting sessions could not be read. The figures below were read successfully.") : null,
            // Somebody arrived here by clicking a provider name on a stopped
            // session, and no such provider exists. Without this the selection
            // is cleared and they are left on a table with nothing selected
            // and no sign that the name they clicked is the missing thing.
            // Creating it again is the whole remedy, but provider lifecycle
            // belongs to Admin Console rather than this usage-policy surface.
            view.missing ? React.createElement("div", {
                className: "ps-budget-waiting is-missing", role: "status",
            },
            view.missing.sentence,
            " ",
            React.createElement("button", {
                type: "button", className: "ps-budget-link",
                onClick: () => { controller.closeBudget(); void controller.openAdminConsole(); },
            }, "Open Model Providers")) : null,
            React.createElement("div", {
                className: `ps-budget-body${view.refreshing ? " is-refreshing" : ""}`,
            },
            React.createElement(ProviderTable, { controller, view, defaults }),
            React.createElement("div", { className: "ps-budget-actions" },
                React.createElement(IconButton, {
                    icon: manageIcon,
                    label: "Edit usage policy",
                    className: "ps-mini-button",
                    disabled: !selectedProvider || !selectedProvider.manageable,
                    onClick: () => openSheet({
                        kind: "edit",
                        // Open on the row the reader is standing on: a model
                        // row means they were looking at THAT limit.
                        scope: selected?.kind === "model" ? selected.scope : "*",
                    }),
                }),
                React.createElement("span", { className: "ps-budget-sub" },
                    selected ? selected.providerName : "No provider selected")),
            React.createElement("div", { className: "ps-budget-foot ps-budget-sub" },
                "Manage providers and defaults in Admin Console."),
            // Selecting a row opens its days, with the dashed line at whatever
            // quota the Day cell just showed.
            selected ? React.createElement(ProviderDayChart, { controller, view }) : null,
            selected ? React.createElement(ProviderSystemSpend, { view }) : null));
    }

    return React.createElement("div", { className: "ps-budget-surface" },
        head,
        // Two tabs: the per-provider table (meters, people's turns, limits)
        // and the Cluster summary (the ledger, every turn, by model).
        React.createElement("div", { className: "ps-budget-tabs", role: "tablist" },
            [["providers", "Providers"], ["summary", "Cluster summary"], ["agents", "Agents"]].map(([id, label]) => React.createElement("button", {
                key: id, type: "button", role: "tab",
                "aria-selected": (controller.getState().budget?.tab || "providers") === id,
                className: `ps-budget-tab${(controller.getState().budget?.tab || "providers") === id ? " is-on" : ""}`,
                onClick: () => controller.setBudgetTab(id),
            }, label))),
        (controller.getState().budget?.tab || "providers") === "summary"
            ? React.createElement("div", { className: "ps-budget" }, React.createElement(ClusterSummaryPane, { controller }))
            : (controller.getState().budget?.tab === "agents"
                ? React.createElement("div", { className: "ps-budget" }, React.createElement(AgentUsagePane, { controller }))
                : React.createElement("div", { className: "ps-budget" }, body)),
        sheetEl);
}
