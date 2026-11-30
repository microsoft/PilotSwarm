// Review ux-tester-fixes round 3 (B): the portal's Back and Forward over the Workflow tab's places, driven as the navigation
// hook drives them (a gesture's before and after, a reconcile of what is shown, pruning, Back and Forward), through every
// sequence of up to six steps over: open a list (A or B), open Run A1, open a Definition (A or B), delete A1 (it completes
// after the gesture's snapshot; a Run A1 shown falls back to list A), Back and Forward.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createViewHistory, staleViewEntry, viewKey, workflowStopRunId } from "../src/navigation/view-history.js";

const view = shown => ({ mode: "workspace", sessionId: "owner", canvasOpen: true, canvasSlot: 1, sidePaneTab: "workflow",
    workflowRowId: shown.runId, workflowTab: { ownerId: "owner", screen: shown.screen, runId: shown.runId, definition: shown.def,
        view: { definition: "definition", list: "list", run: "workflows" }[shown.screen], workflowId: shown.runId } });
const shownOf = entry => ({ screen: entry.workflowTab.screen, def: entry.workflowTab.definition, runId: entry.workflowTab.runId });
const same = (a, b) => a.screen === b.screen && a.def === b.def && a.runId === b.runId;

function simulate(sequence) {
    const history = createViewHistory(null);
    const gone = [];
    let shown = { screen: "definition", def: "A", runId: null };
    history.visit(view(shown));
    let lastBack = null;
    const stale = entry => staleViewEntry(entry, gone);
    // The hook's settle: the current place is what is shown; stale places go; neighbours now the same merge, keeping the newest.
    const settle = () => {
        history.replace(view(shown));
        const before = history.entries.map((entry, position) => ({ entry, current: position === history.index }));
        history.prune(stale);
        // The oracle: the surviving places, each its group's newest snapshot, the current place on its group.
        const groups = [];
        for (const item of before.filter(item => item.current || !stale(item.entry))) {
            const last = groups.at(-1);
            if (last && viewKey(last.members[0].entry) === viewKey(item.entry)) last.members.push(item);
            else groups.push({ members: [item] });
        }
        // The current place is what is shown now; any other merged place keeps its newest member's snapshot.
        const newest = group => group.members.find(item => item.current)?.entry
            ?? group.members.reduce((best, item) => (history.takenAt(item.entry) >= history.takenAt(best.entry) ? item : best)).entry;
        assert.deepEqual(history.entries, groups.map(newest), `${sequence}: each merged place keeps the newest snapshot`);
        assert.equal(history.index, groups.findIndex(group => group.members.some(item => item.current)), `${sequence}: the current place`);
    };
    const gesture = next => { const before = view(shown); shown = next; history.replace(before); history.visit(view(shown)); settle(); };
    const go = delta => {
        settle();
        const from = { ...shown };
        const destination = history.destination(delta);
        if (!destination) return null;
        assert.notEqual(viewKey(destination), viewKey(history.current), `${sequence}: ${delta < 0 ? "Back" : "Forward"} changes the screen`);
        shown = shownOf(history.move(delta));
        settle();
        return from;
    };
    const actions = {
        listA: () => gesture({ screen: "list", def: "A", runId: null }),
        listB: () => gesture({ screen: "list", def: "B", runId: null }),
        runA1: () => { if (!gone.includes("A1")) gesture({ screen: "run", def: "A", runId: "A1" }); },
        defA: () => gesture({ screen: "definition", def: "A", runId: null }),
        defB: () => gesture({ screen: "definition", def: "B", runId: null }),
        deleteA1: () => {
            if (gone.includes("A1")) return;
            gesture({ ...shown });
            gone.push("A1");
            if (shown.runId === "A1") shown = { screen: "list", def: "A", runId: null };
            settle();
        },
    };
    let previous = null;
    for (const name of sequence) {
        if (name === "back") {
            const from = go(-1);
            lastBack = from ? { from } : null;
        } else if (name === "forward") {
            const from = go(1);
            // Forward right after Back returns to the same screen and its snapshot.
            if (from && previous === "back" && lastBack) assert.ok(same(shown, lastBack.from), `${sequence}: Forward after Back`);
        } else actions[name]();
        if (name !== "back") lastBack = name === "forward" ? lastBack : null;
        previous = name;
        const keys = history.entries.map(viewKey);
        keys.forEach((key, at) => assert.ok(at === 0 || keys[at - 1] !== key, `${sequence}: no two neighbours are the same place`));
        for (const entry of history.entries) assert.ok(!gone.includes(workflowStopRunId(entry.workflowTab)), `${sequence}: no place shows a gone Run`);
        assert.ok(same(shownOf(history.current), shown), `${sequence}: the current place is what is shown`);
    }
}

const ACTIONS = ["listA", "listB", "runA1", "defA", "defB", "deleteA1", "back", "forward"];

test("round 3 B: every sequence of up to six steps keeps Back and Forward on distinct, live, newest places", () => {
    let sequences = 0;
    const walk = prefix => {
        if (prefix.length) { sequences += 1; simulate(prefix); }
        if (prefix.length === 6) return;
        for (const name of ACTIONS) walk([...prefix, name]);
    };
    walk([]);
    assert.equal(sequences, [1, 2, 3, 4, 5, 6].reduce((sum, depth) => sum + 8 ** depth, 0));
    console.log(`round 3 B: ${sequences} sequences`);
});

test("round 3 B: Workflows(A) → Run(A1) → Workflows(B) → Definition(B), A1 deleted: Back gives list B; Forward gives Definition B", () => {
    const history = createViewHistory(null);
    const gone = [];
    const shown = [{ screen: "list", def: "A", runId: null }, { screen: "run", def: "A", runId: "A1" }, { screen: "list", def: "B", runId: null },
        { screen: "definition", def: "B", runId: null }];
    for (const item of shown) history.visit(view(item));
    gone.push("A1");
    history.prune(entry => staleViewEntry(entry, gone));
    assert.deepEqual(history.entries.map(entry => entry.workflowTab.screen), ["list", "definition"]);
    assert.equal(history.move(-1).workflowTab.definition, "B", "the newest list");
    assert.equal(history.move(1).workflowTab.definition, "B");
});
