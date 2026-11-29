/**
 * Build 4.3 UX test fixes (owner rulings 2026-11-29):
 * - 2: the Node panel's visit picker chooses a visit as the TUI's [ ] do (workflowVisitSteps);
 * - 4: a selected card that a resize hides is panned into view at the same zoom (workflowPanIntoView);
 * - 6: a revision says who saved it as "a person · <name>" and when as "18:51 PST".
 *
 * Run: node --test test/workflow-ux-b44.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as visitIo from "../src/workflow-visit-io.js";
import * as graphLayout from "../src/workflow-graph-layout.js";
import { sessionRevisionAuthorWords, sessionRevisionInfoWords, sessionRevisionOptionLabel } from "../src/workflow-session-definitions.js";
import { RUN } from "./workflow-fixtures.mjs";

test("ruling 2: the visit picker steps to the older and newer visit through the selected execution, as the TUI's [ ] do", () => {
    const visits = [4, 3, 2, 1].map(n => ({ id: `nx-poll-${n}`, ordinal: n }));
    const node = { id: "poll", executions: visits };
    // The latest visit shown: older is visit 3; nothing newer.
    const latest = visitIo.workflowVisitSteps(node, RUN, "nx-poll-4");
    assert.deepEqual(latest.older, { runId: RUN, stateId: "poll", executionId: "nx-poll-3" });
    assert.equal(latest.newer, undefined);
    // Visit 2 shown: older is 1, newer is 3.
    const two = visitIo.workflowVisitSteps(node, RUN, "nx-poll-2");
    assert.equal(two.older.executionId, "nx-poll-1");
    assert.equal(two.newer.executionId, "nx-poll-3");
    // Visit 3 shown: newer is the latest again (no chosen visit).
    assert.equal(visitIo.workflowVisitSteps(node, RUN, "nx-poll-3").newer, null);
    assert.equal(visitIo.workflowVisitSteps(node, RUN, "nx-poll-1").older, undefined);
    // One visit, or a visit not in the list: no picker.
    assert.equal(visitIo.workflowVisitSteps({ id: "poll", executions: [visits[0]] }, RUN, "nx-poll-4"), null);
    assert.equal(visitIo.workflowVisitSteps(node, RUN, "nx-other"), null);
});

test("ruling 4: a card a resize hid is panned into view at the same zoom; a visible one is left", () => {
    const area = { width: 470, height: 240 };
    const box = { x: 100, y: 500, width: 160, height: 56 };
    // Below the view: panned up so its bottom edge is inside, at the same zoom.
    const panned = graphLayout.workflowPanIntoView({ x: 0, y: 0, zoom: 0.5 }, box, area);
    assert.equal(panned.zoom, 0.5);
    assert.equal(panned.x, 0);
    assert.ok(panned.y + (box.y + box.height) * 0.5 <= area.height && panned.y + box.y * 0.5 >= 0, JSON.stringify(panned));
    // Visible: no change.
    assert.equal(graphLayout.workflowPanIntoView({ x: 0, y: -150, zoom: 0.5 }, box, area), null);
    // Left of the view: panned right.
    const left = graphLayout.workflowPanIntoView({ x: -200, y: -150, zoom: 1 }, { x: 0, y: 160, width: 160, height: 56 }, area);
    assert.equal(left.zoom, 1);
    assert.ok(left.x >= 0, JSON.stringify(left));
});

test("ruling 6: a revision says who saved it as a person · <name>, and when as the clock with its zone", () => {
    const person = { revision: 2, valid: true, semver: "1.1.0", actor: { kind: "user", provider: "p", subject: "s", display: "Affan (dev)" } };
    assert.equal(sessionRevisionAuthorWords(person), "by a person · Affan (dev)");
    assert.equal(sessionRevisionAuthorWords({ actor: { kind: "user", provider: "p", subject: "s" } }), "by a person");
    assert.equal(sessionRevisionOptionLabel(person, { time: "18:51:10 PST" }), "Revision 2 · by a person · Affan (dev) · 18:51 PST · version 1.1.0");
    const definition = { currentRevision: 2, revisions: [person] };
    assert.deepEqual(sessionRevisionInfoWords(definition, 2, { time: "18:51:10 PST", timeTitle: "2026-11-28 18:51:10 PST" }).slice(0, 2),
        [{ key: "author", text: "by a person · Affan (dev)" }, { key: "time", text: "18:51 PST", title: "2026-11-28 18:51:10 PST" }]);
});
