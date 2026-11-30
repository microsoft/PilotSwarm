// Review ux-tester-fixes rounds 3 and 4 (B): the portal's Back and Forward over the Workflow tab's places, driven as the
// navigation hook drives them, through every sequence of up to six steps. A small emulation of the session Workflow tab
// (its state, what it resolves and renders, with the real screen rule workflowTabScreenOf) feeds the REAL history: the
// snapshot (workflowTabSnapshot), a gesture's before and after, the settle (settleViewHistory: reconcile, revise, merge),
// Back and Forward with the restore patch (workflowTabPatch), and a reload (serialize, createViewHistory and
// workflowTabOnReload). Each step's state is carried to the next through serialize and createViewHistory, so every
// sequence also crosses the stored form. The oracle (which places survive, and which snapshot each keeps) uses its own
// key and rules, not the history's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { workflowTabScreenOf } from "pilotswarm/ui-core";
import {
    cleanView, createViewHistory, recordStartupView, settleViewHistory, viewKey, workflowTabOnReload, workflowTabPatch, workflowTabSnapshot,
} from "../src/navigation/view-history.js";

const OWNER = "owner";
const DEFINITIONS = ["A", "B", "C"];
const RUN_DEFINITION = { A1: "A" };

function app() {
    return { history: createViewHistory(null), tab: null, row: null, gone: [], defaultDefinition: "A", shown: null };
}
/** The session Workflow tab's render: the Workflow shown (its row, known not gone), the screen, the definition resolved. */
function render(w) {
    const runId = w.row && !w.gone.includes(w.row) ? w.row : null;
    const tab = w.tab ?? {};
    const screen = workflowTabScreenOf({ tabView: tab.view ?? null, runId });
    const definitionId = runId ? RUN_DEFINITION[runId] : DEFINITIONS.includes(tab.sessionDefinitionId) ? tab.sessionDefinitionId : w.defaultDefinition;
    w.shown = { screen: screen.screen, runId: screen.runId, definitionId, revision: 1, field: "sessionDefinitionId" };
}
const capture = w => cleanView({ mode: "workspace", sessionId: OWNER, canvasOpen: true, canvasSlot: 1, sidePaneTab: "workflow",
    workflowRowId: w.row, workflowTab: workflowTabSnapshot({ ownerId: OWNER, tab: w.tab, shown: w.shown }) });
const patchTab = (w, patch) => { w.tab = { ...(w.tab ?? {}), ...patch }; };
/** The hook's settle after a commit: reconcile a change of screen, revise for the gone Workflows, merge. */
const settle = (w, whole = false) => {
    const before = w.history.entries.map((entry, position) => ({ entry, current: position === w.history.index }));
    const shown = capture(w);
    settleViewHistory(w.history, shown, w.gone, { whole });
    expectSettled(w, before, shown, whole);
};
/** A gesture: the view before it is kept in the current place, the view after it is visited, then the settle. */
function gesture(w, change) {
    const before = capture(w);
    change(w);
    render(w);
    w.history.replace(before);
    w.history.visit(capture(w));
    settle(w);
}
/** Back or Forward: the whole current view is kept first; the place moved to is restored as the hook restores it. */
function move(w, delta) {
    settle(w, true);
    if (!w.history.destination(delta)) return false;
    const from = viewKey(capture(w));
    const place = w.history.move(delta);
    if (place.workflowTab) patchTab(w, workflowTabPatch(place.workflowTab));
    w.row = place.workflowRowId && !w.gone.includes(place.workflowRowId) ? place.workflowRowId : null;
    render(w);
    settle(w);
    assert.notEqual(viewKey(capture(w)), from, "Back and Forward change the screen");
    return true;
}
/**
 * A reload: the stored places, a fresh tab, the saved place's tab context brought back, the startup view recorded
 * (recordStartupView), then the settle. Round 5: `early`, the fresh page's tab renders its default first and the startup
 * view is taken from that report, before the restored tab renders (visit before render); else after it.
 */
function reload(w, early) {
    const keys = w.history.entries.map(viewKey), index = w.history.index;
    const saved = w.history.serialize();
    w.history = createViewHistory(saved);
    const place = w.history.current;
    w.tab = null;
    w.row = place?.workflowRowId && !w.gone.includes(place.workflowRowId) ? place.workflowRowId : null;
    if (early) render(w);
    const reloaded = workflowTabOnReload(place, { sessions: { activeSessionId: OWNER }, ui: { workflowTabs: {} } });
    if (reloaded) patchTab(w, reloaded.patch);
    if (!early) render(w);
    recordStartupView(w.history, capture(w));
    if (early) render(w);
    settle(w);
    assert.deepEqual(w.history.entries.map(viewKey), keys, "a reload keeps the places");
    assert.equal(w.history.index, index, "and the current place");
}

const ACTIONS = {
    // The definition picker: that definition (the owner selected when a Workflow was shown).
    pickA: w => gesture(w, x => { patchTab(x, { sessionDefinitionId: "A", sessionRevision: null, workflowId: null }); x.row = null; }),
    pickB: w => gesture(w, x => { patchTab(x, { sessionDefinitionId: "B", sessionRevision: null, workflowId: null }); x.row = null; }),
    // The Definition and Workflows icons change only the tab's view (a Workflow row stays highlighted).
    defIcon: w => gesture(w, x => patchTab(x, { view: "definition" })),
    listIcon: w => gesture(w, x => patchTab(x, { view: "list", sessionDefinitionId: x.shown.definitionId })),
    runA1: w => { if (!w.gone.includes("A1")) gesture(w, x => { patchTab(x, { view: "workflows", workflowId: "A1", sessionRevision: null }); x.row = "A1"; }); },
    // Another definition becomes the default while the person is elsewhere (no gesture).
    newDefault: w => { w.defaultDefinition = w.defaultDefinition === "A" ? "B" : "A"; render(w); settle(w); },
    // Delete… on A1: the click's snapshot, then the deletion lands (its row is no longer selected).
    deleteA1: w => {
        if (w.gone.includes("A1")) return;
        gesture(w, () => {});
        w.gone.push("A1");
        if (w.row === "A1") w.row = null;
        render(w);
        settle(w);
    },
    back: w => { w.lastBack = { from: shownOf(w), moved: move(w, -1) }; },
    forward: w => {
        const after = w.previous === "back" && w.lastBack?.moved ? w.lastBack.from : null;
        if (move(w, 1) && after) assert.deepEqual(shownOf(w), after, "Forward after Back returns to the same screen and snapshot");
    },
    reload: w => reload(w, false),
    reloadEarly: w => reload(w, true),
};
const shownOf = w => ({ screen: w.shown.screen, definitionId: w.shown.definitionId, runId: w.shown.runId });

// The oracle's own rules: a place is its screen and its row; a Run of a gone Workflow is dropped (unless current); any other
// place loses the gone row and Run; neighbours with the same key merge into the newest snapshot (round 5: wherever the
// current place is), and the current place is the merged one.
const own = entry => `${entry.workflowRowId}|${entry.workflowTab?.screen}`;
const content = entry => JSON.stringify({ ...entry, seq: null });
function expectSettled(w, before, shown, whole) {
    const gone = id => Boolean(id) && w.gone.includes(id);
    let list = before.map(item => ({ ...item }));
    const current = list.find(item => item.current);
    if (current && (whole || own(shown) !== own(current.entry))) current.entry = { ...shown, seq: Infinity };
    list = list.flatMap(item => {
        const tab = item.entry.workflowTab;
        if (tab?.screen === "run" && gone(tab.runId ?? tab.workflowId)) return item.current ? [item] : [];
        if (!gone(item.entry.workflowRowId) && !gone(tab?.workflowId) && !gone(tab?.runId)) return [item];
        return [{ ...item, entry: { ...item.entry, workflowRowId: gone(item.entry.workflowRowId) ? null : item.entry.workflowRowId,
            workflowTab: tab ? { ...tab, workflowId: gone(tab.workflowId) ? null : tab.workflowId, runId: gone(tab.runId) ? null : tab.runId } : tab } }];
    });
    const groups = [];
    for (const item of list) {
        const last = groups.at(-1);
        if (last && own(last[0].entry) === own(item.entry)) last.push(item); else groups.push([item]);
    }
    const shows = group => group.reduce((a, b) => (b.entry.seq > a.entry.seq ? b : a)).entry;
    assert.deepEqual(w.history.entries.map(content), groups.map(shows).map(content), "each place keeps the right snapshot");
    assert.equal(w.history.index, groups.findIndex(group => group.some(item => item.current)), "the current place");
}
function check(w) {
    const keys = w.history.entries.map(viewKey);
    keys.forEach((key, at) => assert.ok(at === 0 || keys[at - 1] !== key, "no two neighbours are the same place"));
    for (const entry of w.history.entries) {
        const tab = entry.workflowTab;
        assert.ok(!(tab?.screen === "run" && w.gone.includes(tab.runId)), "no place shows a gone Run");
        assert.ok(!w.gone.includes(entry.workflowRowId), "no place selects a gone Workflow");
    }
    assert.equal(w.history.current.workflowTab.screen, w.shown.screen, "the current place is the screen shown");
    for (const delta of [-1, 1]) {
        const destination = w.history.destination(delta);
        if (destination) assert.notEqual(viewKey(destination), viewKey(w.history.current), "Back and Forward lead to another screen");
    }
}
/** The next step's world, carried through the stored form. */
function clone(w) {
    return { ...w, history: createViewHistory(w.history.serialize()), tab: w.tab ? { ...w.tab } : null, gone: [...w.gone],
        lastBack: w.lastBack ? { ...w.lastBack } : null };
}
function start() {
    const w = app();
    render(w);
    w.history.visit(capture(w));
    return w;
}
const NAMES = Object.keys(ACTIONS);

test("round 4 B: every sequence of up to six steps over the pickers, the icons, a Run, a new default, a deletion, Back, Forward and a reload keeps the places right", () => {
    let sequences = 0;
    const walk = (w, prefix) => {
        if (prefix.length) {
            sequences += 1;
            try { check(w); } catch (error) { error.message = `${prefix.join(",")}: ${error.message}`; throw error; }
        }
        if (prefix.length === 6) return;
        for (const name of NAMES) {
            const next = clone(w);
            try { ACTIONS[name](next); } catch (error) { error.message = `${[...prefix, name].join(",")}: ${error.message}`; throw error; }
            next.previous = name;
            walk(next, [...prefix, name]);
        }
    };
    walk(start(), []);
    assert.equal(sequences, [1, 2, 3, 4, 5, 6].reduce((sum, depth) => sum + NAMES.length ** depth, 0));
    console.log(`round 4 B: ${sequences} sequences (${NAMES.length} actions, depth ≤ 6)`);
});

const run = names => { const w = start(); for (const name of names) { ACTIONS[name](w); w.previous = name; } return w; };

test("round 4 B, reviewer repro 1: Back shows the Definition displayed then, though another definition became the default since", () => {
    // The default Definition (A then, nothing chosen), the Workflows list, B made the default meanwhile, Back.
    const w = run(["listIcon", "newDefault", "back"]);
    assert.deepEqual(shownOf(w), { screen: "definition", definitionId: "A", runId: null });
    assert.equal(w.history.entries[0].workflowTab.sessionDefinitionId, "A", "the place keeps the definition displayed");
});

test("round 4 B, reviewer repro 2: a place saved as a list stays a list once its remembered Workflow is found; the reload guard keeps the saved screen", () => {
    // A list shown because the Workflow remembered (view "workflows") was not found then.
    const tab = { ownerId: OWNER, workflowId: "A1", definition: null, sessionDefinitionId: "A", view: "workflows", sessionRevision: null,
        screen: "list", runId: null };
    assert.equal(workflowTabPatch(tab).view, "list");
    // A place that only knows its screen is still brought back on reload.
    const entry = cleanView({ mode: "workspace", sessionId: OWNER, workflowTab: { ownerId: OWNER, screen: "definition" } });
    assert.deepEqual(workflowTabOnReload(entry, { sessions: { activeSessionId: OWNER }, ui: { workflowTabs: {} } })?.patch.view, "definition");
});

test("round 4 B, reviewer repro 3: List → Run A1 → Definition → List, A1 deleted: the Definition stays, under its owner", () => {
    // (The history starts at the default Definition.) The Definition icon keeps A1's row highlighted.
    const w = run(["listIcon", "runA1", "defIcon", "listIcon"]);
    assert.deepEqual(w.history.entries.map(entry => entry.workflowRowId), [null, null, "A1", "A1", "A1"]);
    ACTIONS.deleteA1(w);
    assert.deepEqual(w.history.entries.map(entry => entry.workflowTab.screen), ["definition", "list", "definition", "list"]);
    assert.ok(w.history.entries.every(entry => entry.workflowRowId === null));
    ACTIONS.back(w);
    assert.equal(w.shown.screen, "definition");
    assert.equal(w.row, null, "no gone row selected");
});

test("round 4 B, reviewer repro 4: List(A) → Run A1 → List(B) → Definition; Back to the first list; pick C; Forward; A1 deleted: the merged list keeps C, also after a reload", () => {
    for (const reloadFirst of [false, true]) {
        // (The history starts at the default Definition.) pickB with no Workflow shown is the list of B.
        const w = run(["listIcon", "runA1", "pickB", "defIcon", "back", "back", "back"]);
        assert.deepEqual(w.history.entries.map(entry => entry.workflowTab.screen), ["definition", "list", "run", "list", "definition"]);
        assert.deepEqual(shownOf(w), { screen: "list", definitionId: "A", runId: null });
        gesture(w, x => patchTab(x, { sessionDefinitionId: "C", sessionRevision: null, workflowId: null }));
        w.previous = "pickC";
        assert.equal(w.history.entries.length, 5, "picking C adds no place");
        ACTIONS.forward(w); ACTIONS.forward(w); ACTIONS.forward(w);
        assert.equal(w.shown.screen, "definition");
        if (reloadFirst) ACTIONS.reload(w);
        ACTIONS.deleteA1(w);
        assert.deepEqual(w.history.entries.map(entry => entry.workflowTab.screen), ["definition", "list", "definition"]);
        assert.equal(w.history.entries[1].workflowTab.sessionDefinitionId, "C", `reload ${reloadFirst}: the newest list snapshot`);
        ACTIONS.back(w);
        assert.deepEqual(shownOf(w), { screen: "list", definitionId: "C", runId: null });
    }
});

test("round 5 B, reviewer repro 1: Definition(A) → List(B) → Definition(C), Back to List(B), reload with the default Definition reported first: Forward still leads to Definition(C)", () => {
    const w = run(["listIcon", "pickB", "defIcon"]);
    gesture(w, x => patchTab(x, { sessionDefinitionId: "C", sessionRevision: null, workflowId: null }));
    w.previous = "pickC";
    ACTIONS.back(w);
    assert.deepEqual(shownOf(w), { screen: "list", definitionId: "B", runId: null });
    for (const early of [true, false]) {
        reload(w, early);
        assert.ok(w.history.destination(1), `reload (${early ? "visit before render" : "render before visit"}) keeps Forward`);
        assert.equal(w.history.current.workflowTab.sessionDefinitionId, "B", "the saved place, not the report from before the restore");
    }
    ACTIONS.forward(w);
    assert.deepEqual(shownOf(w), { screen: "definition", definitionId: "C", runId: null });
});

test("round 5 B, reviewer repro 2: List(A) → Run A1 → List(B), Back twice, A1 deleted in the background: the merged list is the newest snapshot (B)", () => {
    const w = run(["listIcon", "runA1", "pickB", "back", "back"]);
    assert.deepEqual(shownOf(w), { screen: "list", definitionId: "A", runId: null });
    const [a, b] = [w.history.entries[1], w.history.entries[3]];
    assert.ok(b.seq > a.seq);
    w.gone.push("A1");
    render(w);
    settle(w);
    assert.deepEqual(w.history.entries.map(entry => entry.workflowTab.screen), ["definition", "list"]);
    assert.equal(w.history.index, 1, "the cursor is on the merged place");
    assert.equal(w.history.entries[1].workflowTab.sessionDefinitionId, "B");
    assert.equal(w.history.entries[1].seq, b.seq);
});

test("round 5 B, reviewer repro 3: the first stage's Definition keeps the child it showed (a version or a draft) through storage, Back and a reload", () => {
    const shown = { screen: "definition", runId: null, definitionId: "watch-flow", revision: null, field: "definition", child: "wf-older" };
    const tab = { view: "definition", definition: "watch-flow", versionChild: "wf-newest", definitionChild: null };
    const place = cleanView({ mode: "workspace", sessionId: OWNER, canvasOpen: true, sidePaneTab: "workflow",
        workflowTab: workflowTabSnapshot({ ownerId: OWNER, tab, shown }) });
    const history = createViewHistory(null);
    history.visit(place);
    const stored = createViewHistory(history.serialize()).current;
    assert.equal(stored.workflowTab.definitionChild, "wf-older");
    assert.deepEqual(workflowTabPatch(stored.workflowTab), { workflowId: null, definition: "watch-flow", sessionDefinitionId: null, view: "definition",
        sessionRevision: null, definitionChild: "wf-older", versionChild: null });
    assert.equal(workflowTabOnReload(stored, { sessions: { activeSessionId: OWNER }, ui: { workflowTabs: {} } }).patch.definitionChild, "wf-older");
    // The session (second stage) renderer has no child: its places restore no child fields.
    assert.equal("definitionChild" in workflowTabPatch({ ...stored.workflowTab, definitionChild: null }), false);
});

test("round 4 B: places stored without a count are taken in their order", () => {
    const entries = ["A", "B"].map(definition => cleanView({ mode: "workspace", sessionId: OWNER, canvasOpen: true, sidePaneTab: "workflow",
        workflowTab: { ownerId: OWNER, screen: "list", sessionDefinitionId: definition } }));
    const legacy = JSON.stringify({ version: 1, entries: entries.map(entry => ({ ...entry, seq: undefined })), index: 1 });
    const history = createViewHistory(legacy);
    assert.deepEqual(history.entries.map(entry => entry.seq), [1, 2]);
    history.prune(entry => entry);
    assert.deepEqual(history.entries.map(entry => entry.workflowTab.sessionDefinitionId), ["B"]);
});
