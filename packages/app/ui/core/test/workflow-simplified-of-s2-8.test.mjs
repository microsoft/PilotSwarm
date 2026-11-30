/**
 * OF-S2-8 (owner, 2026-11-07, released 23:19Z), part A: the Workflow tab's header on a session's definitions.
 * - 23:15Z "no need to have the 'ask the session for a new definition' option": gone from both definition pickers.
 * - 23:18Z: "label the two text boxes ... Definition, Revision ... put [Rev] up on the same line as the definition, so
 *   Definition -> combo box and then Rev -> combo box and then the ... toggle buttons"; the owner info is "the dimmed
 *   info below". 23:19Z: Start at the end of the same row; a phone wraps to two lines (Definition, then Rev, the icons and
 *   Start…); the Workflow picker gets a visible "Workflow" label too.
 * - 2026-11-29: a phone has the compact header instead (row one: Definition, Rev, the icons, full screen; row two: YAML,
 *   Compare, Start… and Panes); the labels are read, not shown.
 * The mounted cases (one line at 1440 px, two at 390 px, focus kept across views) are the browser specs "OF-S2-8".
 *
 * Run: node --test ui/core/test/workflow-simplified-of-s2-8.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { appReducer, createInitialState } from "../src/index.js";
import { sessionDefinitionsModel, sessionRevisionFace, sessionRevisionInfoWords } from "../src/workflow-session-definitions.js";
import { SessionWorkflowTab } from "../../react/src/workflow-session-tab.js";
import { workflowStateGlyph } from "../../react/src/workflow-tab.js";

const OWNER = "owner-1";
const T0 = "2026-11-07T09:00:00.000Z";
const at = minutes => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const rev = (revision, extra = {}) => ({ definitionId: "def-hn", revision, valid: true, semver: "1.0.0", yamlSha256: `sha-${revision}`, irSha256: `ir-${revision}`,
    basedOn: revision > 1 ? revision - 1 : null, actor: { kind: "session", sessionId: OWNER }, imported: false, createdAt: at(revision), errorCount: 0, ...extra });
const HN = {
    definitionId: "def-hn", ownerSessionId: OWNER, name: "hn-top-watch", currentRevision: 3, source: "session", createdAt: at(1), updatedAt: at(3), deletedAt: null,
    newestValidRevision: 2,
    revisions: [rev(1), rev(2, { actor: { kind: "user", provider: "aad", subject: "s-1", display: "Ada Admin" }, semver: "1.1.0" }),
        rev(3, { valid: false, errorCount: 2, irSha256: null })],
    workflows: [{ workflowSessionId: "wf-a", definitionId: "def-hn", revision: 1, runStatus: "completed", createdAt: at(10) }],
};
const ALPHA = { definitionId: "def-alpha", ownerSessionId: OWNER, name: "alpha", currentRevision: 1, source: "session", createdAt: at(0), updatedAt: at(1),
    deletedAt: null, newestValidRevision: 1, revisions: [rev(1, { definitionId: "def-alpha" })], workflows: [] };
const LOCKED = {
    definitionId: "def-pkg", ownerSessionId: OWNER, name: "loop-lab/health-loop", currentRevision: 1, source: "package", locked: true, packageName: "loop-lab",
    createdAt: at(0), updatedAt: at(0), deletedAt: null, newestValidRevision: 1, packageUpdate: null,
    revisions: [{ ...rev(1, { definitionId: "def-pkg", semver: "0.2.0", actor: { kind: "user", provider: "aad", subject: "s-2", display: "Ada Admin" } }),
        package: { packageId: "p", packageName: "loop-lab", semver: "0.2.0", sha256: "s", cardDigest: "c" } }],
    workflows: [],
};

const controllerWith = (tab = {}) => {
    let state = createInitialState({ mode: "api" });
    state = appReducer(state, { type: "ui/workflowTab", ownerId: OWNER, patch: tab });
    return { getState: () => state, subscribe: () => () => {}, dispatch: () => {}, setPrompt() {} };
};
const render = (tab, list = [HN, ALPHA, LOCKED], { phone = false } = {}) => {
    const saved = globalThis.window;
    if (phone) globalThis.window = { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) };
    try {
        return renderToStaticMarkup(React.createElement(SessionWorkflowTab, { controller: controllerWith(tab), mobile: phone,
            modeButtons: React.createElement("button", { type: "button", "aria-label": "Maximize canvas" }), context: { ownerId: OWNER, workflowId: null },
            definitions: sessionDefinitionsModel(list) }));
    } finally {
        if (phone) globalThis.window = saved;
    }
};
const header = html => html.slice(html.indexOf("<header"), html.indexOf("</header>") + 9);
const labelFor = (html, words) => {
    const match = html.match(new RegExp(`<label for="([^"]+)"[^>]*>${words}</label>`));
    assert.ok(match, `a label "${words}"`);
    return match[1];
};
const optionsOf = (html, id) => {
    const select = html.slice(html.indexOf(`id="${id}"`));
    return [...select.slice(0, select.indexOf("</select>")).matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map(match => match[1]);
};

test("no option asks the session for a new definition, in either definition picker; the empty tab still says to ask the session", () => {
    const html = render({ view: "definition", sessionDefinitionId: "def-hn" });
    assert.ok(!html.includes("Ask the session for a new definition"));
    assert.ok(!html.includes("__new__"));
    assert.deepEqual(optionsOf(html, labelFor(html, "Definition")), ["alpha", "hn-top-watch", "loop-lab/health-loop · locked"]);
    const stageOne = fs.readFileSync(new URL("../../react/src/workflow-tab.js", import.meta.url), "utf8");
    assert.ok(!stageOne.includes("Ask the session for a new definition"), "the stage 1 picker too");
    assert.ok(!stageOne.includes("__new__"));
    const empty = render({}, []);
    assert.match(empty, /No definitions yet\./);
    assert.match(empty, /Ask the session to create one\./);
});

test("two rows: Definition and its picker, the view icons, full screen; then Rev and its picker, YAML, Compare, Start… and Delete…", () => {
    // Owner, 2026-11-30T03:17Z: the header is two rows in every layout; the Definition view's own controls are its second.
    const html = render({ view: "definition", sessionDefinitionId: "def-hn" });
    const head = header(html);
    assert.match(head, /^<header class="ps-wf-tab-head is-pickers">/);
    const definitionId = labelFor(head, "Definition");
    assert.match(head, new RegExp(`<select id="${definitionId}"`), "a real label for the definition picker");
    const order = ["Definition</label>", 'aria-label="Definition, Workflows or Run"', 'aria-label="Maximize canvas"'].map(needle => head.indexOf(needle));
    assert.ok(order.every(index => index > 0), JSON.stringify(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order, "in the owner's order");
    for (const needle of [">Rev</label>", 'aria-label="YAML"', 'aria-label="Compare"', 'data-action="start"', 'data-action="delete"']) assert.ok(!head.includes(needle), needle);
    const after = html.slice(html.indexOf("</header>"));
    const bar = after.slice(after.indexOf('<div class="ps-wf-bar is-def-actions">'));
    assert.ok(bar.startsWith('<div class="ps-wf-bar is-def-actions">'), "right under the header");
    const revisionId = labelFor(bar, "Rev");
    assert.match(bar, new RegExp(`<select id="${revisionId}"[^>]*aria-label="Revision"`), "Rev, read aloud as Revision");
    const row = ["Rev</label>", 'aria-label="YAML"', 'aria-label="Compare"', 'data-action="start"'].map(needle => bar.indexOf(needle));
    assert.ok(row.every(index => index > 0), JSON.stringify(row));
    assert.deepEqual([...row].sort((a, b) => a - b), row);
    // The faces are short: the name alone, the number alone; the open lists keep the detail.
    assert.deepEqual([...head.matchAll(/<span class="ps-wf-picker-face-text">([^<]*)<\/span>/g)].map(match => match[1]), ["hn-top-watch"]);
    assert.match(bar, /<span class="ps-wf-picker-face-text">3<\/span>/);
    assert.deepEqual(optionsOf(bar, revisionId).map(words => words.replace(/ · \d{4}-\d{2}-\d{2} \d{1,2}:\d{2}:\d{2}| · \d{1,2}:\d{2}:\d{2}/, " · T")),
        ["Revision 3 · newest · by the session · T · not valid · version 1.0.0", "Revision 2 · by Ada Admin · T · version 1.1.0", "Revision 1 · by the session · T · version 1.0.0"]);
});

// Owner 2026-11-30T04:30Z: the words are the end of the Definition view's second row (no line of their own), muted, and give
// way in order (who, then the version, then the time; newest or older last: their data-give-way, whole parts, fitInfoParts);
// the whole is the tooltip.
const infoOf = html => {
    const at = html.lastIndexOf("<span", html.indexOf('data-field="revision-info"'));
    const rest = html.slice(at);
    let depth = 0, end = 0;
    for (const match of rest.matchAll(/<(\/?)span\b[^>]*>/g)) { depth += match[1] ? -1 : 1; if (depth === 0) { end = match.index + match[0].length; break; } }
    return rest.slice(0, end);
};
/** The words' parts, joined as CSS draws them (a " · " before each but the first). */
const wordsOf = line => line.replace(/<[^>]+>/g, "");
test("the Definition view's words in its second row: who, when without seconds, version, newest, not valid; a package's from … locked", () => {
    const html = render({ view: "definition", sessionDefinitionId: "def-hn" });
    const line = infoOf(html);
    const words = wordsOf(line);
    // "not valid" leads (it says why Start is off) and never gives way.
    assert.match(words, /^not valid · by the session · (\d{4}-\d{2}-\d{2} )?\d{1,2}:\d{2} · version 1\.0\.0 · newest$/);
    assert.match(line, /<span data-field="not-valid" class="ps-wf-info-error">not valid<\/span>/, "not valid keeps the danger colour");
    assert.match(line, /^<span class="ps-wf-bar-text is-info ps-wf-info" role="status" data-field="revision-info" title="not valid · by the session · [^"]+ · newest">/);
    assert.match(line, /<span class="ps-wf-info-part" data-give-way="1000"><span class="ps-wf-info-dot" aria-hidden="true"> · <\/span><span data-field="author">/);
    assert.match(line, /<span class="ps-wf-info-part" data-give-way="0"><span data-field="not-valid"/, "not valid leads and never gives way");
    const row = html.slice(html.indexOf('<div class="ps-wf-bar is-def-actions"'));
    assert.ok(row.indexOf('data-field="revision-info"') < row.indexOf("</div>"), "on the second row");
    // An older revision chosen: its own author and version, no "newest".
    const older = render({ view: "definition", sessionDefinitionId: "def-hn", sessionRevision: 2 });
    assert.match(older, /<span class="ps-wf-picker-face-text">2<\/span>/);
    assert.match(wordsOf(infoOf(older)), /^by Ada Admin · (\d{4}-\d{2}-\d{2} )?\d{1,2}:\d{2} · version 1\.1\.0 · older$/);
    // A package's definition: the name alone on the face, its package words on the line.
    const locked = render({ view: "definition", sessionDefinitionId: "def-pkg" });
    assert.match(header(locked), /<span class="ps-wf-picker-face-text">loop-lab\/health-loop<\/span>/);
    // (Make a copy follows once a read says the person may change the session's definitions: the browser specs.)
    assert.match(wordsOf(infoOf(locked)),
        /^by Ada Admin · (\d{4}-\d{2}-\d{2} )?\d{1,2}:\d{2} · version 0\.2\.0 · newest · from loop-lab 0\.2\.0 · locked$/);
    assert.match(locked, /<div class="ps-wf-bar is-def-actions" data-session-definition="locked">/);
});

test("sessionRevisionInfoWords and sessionRevisionFace: pure", () => {
    const [hn] = sessionDefinitionsModel([HN]);
    assert.deepEqual(sessionRevisionInfoWords(hn, 3, { time: "09:03:00", timeTitle: "2026-11-07 09:03:00 UTC" }), [
        { key: "author", text: "by the session" }, { key: "time", text: "09:03", title: "2026-11-07 09:03:00 UTC" }, { key: "version", text: "version 1.0.0" },
        { key: "newest", text: "newest" }, { key: "not-valid", text: "not valid" }]);
    assert.deepEqual(sessionRevisionInfoWords(hn, 1, { time: "2026-11-06 22:18:01" }).map(part => part.text),
        ["by the session", "2026-11-06 22:18", "version 1.0.0"]);
    assert.deepEqual(sessionRevisionInfoWords(hn, 9), []);
    assert.deepEqual(sessionRevisionInfoWords(null, 1), []);
    const [locked] = sessionDefinitionsModel([LOCKED]);
    assert.deepEqual(sessionRevisionInfoWords(locked, 1).map(part => part.text), ["by Ada Admin", "version 0.2.0", "newest", "from loop-lab 0.2.0 · locked"]);
    assert.equal(sessionRevisionFace(12), "12");
    assert.equal(sessionRevisionFace(null), "—");
});

test("the Workflows view: Definition with its label and the view icons; no Rev, YAML, Compare or Start in the row", () => {
    const html = render({ view: "workflows", sessionDefinitionId: "def-hn" });
    const head = header(html);
    labelFor(head, "Definition");
    assert.ok(!head.includes(">Rev</label>"));
    for (const needle of ['aria-label="YAML"', 'aria-label="Compare"', 'data-action="start"']) assert.ok(!head.includes(needle), needle);
    assert.match(head, /aria-label="Definition, Workflows or Run"/);
    assert.ok(!html.includes('data-field="revision-info"'));
});

// Owner 2026-11-29: a phone's compact header replaces the two wrapped lines: row one has the pickers, the icons and full
// screen; row two (the Definition view's own bar) has YAML, Compare, Start… and Panes. Review header-two-rows R3-4: Rev is
// in row one, after the Definition picker (as a Workflow's "#2/2").
test("a phone: the Definition view's compact header: Definition, Rev, the icons and full screen; then YAML, Compare, Start…, Delete… and Panes", () => {
    const html = render({ view: "definition", sessionDefinitionId: "def-hn" }, undefined, { phone: true });
    const head = header(html);
    assert.match(head, /^<header class="ps-wf-tab-head is-pickers is-compact">/);
    const order = ["Definition</label>", "Rev</label>", 'class="ps-wf-head-rest"', 'aria-label="Definition, Workflows or Run"', 'aria-label="Maximize canvas"']
        .map(needle => head.indexOf(needle));
    assert.ok(order.every(index => index > 0), JSON.stringify(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    for (const needle of ['aria-label="YAML"', 'aria-label="Compare"', 'data-action="start"']) assert.ok(!head.includes(needle), needle);
    const after = html.slice(html.indexOf("</header>"));
    const bar = after.slice(after.indexOf('<div class="ps-wf-bar is-def-actions">'));
    assert.ok(bar.startsWith('<div class="ps-wf-bar is-def-actions">'));
    assert.ok(!bar.includes("Rev</label>"));
    const actions = ['aria-label="YAML"', 'aria-label="Compare"', 'data-action="start"', 'aria-label="Panes — '].map(needle => bar.indexOf(needle));
    assert.ok(actions.every(index => index > 0), JSON.stringify(actions));
    assert.deepEqual([...actions].sort((a, b) => a - b), actions);
    // The Workflows view: Definition, the icons, full screen, one row.
    const list = header(render({ view: "workflows", sessionDefinitionId: "def-hn" }, undefined, { phone: true }));
    assert.match(list, /^<header class="ps-wf-tab-head is-pickers is-compact">/);
    assert.ok(list.indexOf('aria-label="Definition, Workflows or Run"') < list.indexOf('aria-label="Maximize canvas"'));
    // The CSS: one row that does not wrap, the pickers' words read but not shown; the old phone row for the revision picker is gone.
    const css = fs.readFileSync(new URL("../../../web/src/index.css", import.meta.url), "utf8");
    assert.match(css, /\.ps-wf-tab\.is-compact \.ps-wf-tab-head\.is-compact \{ flex-wrap: nowrap;/);
    assert.match(css, /\.ps-wf-tab\.is-compact \.ps-wf-tab-head \.ps-wf-picker-label,\n\.ps-wf-tab\.is-compact \.ps-wf-bar\.is-def-actions \.ps-wf-picker-label \{\n\s*position: absolute;/);
    assert.ok(!css.includes(".ps-wf-bar.is-revisions"));
});

test("Delete… is in the Definition view's second row, before its words, never on the latest-workflow line", () => {
    // Owner, 2026-11-30T03:17Z: the Definition view's second row holds the Rev picker, YAML, Compare, Start… and Delete….
    const withRead = (tab, list, defId, revNum) => {
        let state = createInitialState({ mode: "api" });
        state = appReducer(state, { type: "ui/workflowTab", ownerId: OWNER, patch: tab });
        state = appReducer(state, {
            type: "ui/sessionDefinitionRead",
            ownerId: OWNER,
            key: `${defId}:${revNum}`,
            entry: { phase: "ready", value: { personCommands: true, viewer: { mayChange: true }, revision: { revision: revNum, valid: true, yaml: "" } } },
        });
        const ctrl = { getState: () => state, subscribe: () => () => {}, dispatch: () => {}, setPrompt() {} };
        return renderToStaticMarkup(React.createElement(SessionWorkflowTab, { controller: ctrl, mobile: true,
            context: { ownerId: OWNER, workflowId: null }, definitions: sessionDefinitionsModel(list) }));
    };
    for (const html of [withRead({}, [HN], "def-hn", 3), withRead({ sessionDefinitionId: "def-alpha" }, [ALPHA], "def-alpha", 1)]) {
        const bar = html.slice(html.indexOf('<div class="ps-wf-bar is-def-actions">'));
        assert.match(bar.slice(0, bar.indexOf('data-action="delete"') + 40), /data-action="delete"/, "Delete… in the second row");
        assert.equal(html.split('data-action="delete"').length, 2, "once");
        if (html.includes('data-field="latest-workflow"')) {
            const row = html.slice(html.lastIndexOf("<div", html.indexOf('data-field="latest-workflow"')));
            assert.ok(!row.slice(0, row.indexOf("</div>") + 6).includes('data-action="delete"'), "latest-workflow");
        }
        // The words follow the actions on the same row, after Delete….
        if (html.includes('data-field="revision-info"')) assert.ok(html.indexOf('data-action="delete"') < html.indexOf('data-field="revision-info"'));
    }
    const css = fs.readFileSync(new URL("../../../web/src/index.css", import.meta.url), "utf8");
    assert.match(css, /.ps-wf-line.ps-wf-latest { display: flex; flex-wrap: nowrap;/);
});

test("the Workflow picker says Workflow in words beside it", () => {
    const source = fs.readFileSync(new URL("../../react/src/workflow-tab.js", import.meta.url), "utf8");
    assert.match(source, /h\(FacedPicker, \{ id, label: "Workflow", kind: "is-number"/);
    assert.match(source, /h\("label", \{ htmlFor: id, className: "ps-wf-picker-label"/);
});

// Review F6 (2026-11-29): the phone's compact chip shows a shape per state, so no two states share one and colour is never
// the only cue: Canceling and Canceled differ, and so do Completed and Completed · blocked (or any other outcome).
test("workflowStateGlyph: a distinct shape for every state a chip shows", () => {
    const states = [{ key: "running" }, { key: "waiting" }, { key: "pausing" }, { key: "paused" }, { key: "canceling" }, { key: "canceled" },
        { key: "completed" }, { key: "completed", outcome: "succeeded" }, { key: "completed", outcome: "blocked" }, { key: "failed" }, { key: "not-certain" }];
    const glyphs = states.map(workflowStateGlyph);
    assert.equal(glyphs[6], glyphs[7], "Completed with the succeeded outcome is Completed");
    const distinct = [glyphs[0], glyphs[1], glyphs[2], glyphs[3], glyphs[4], glyphs[5], glyphs[6], glyphs[8], glyphs[9], glyphs[10]];
    assert.equal(new Set(distinct).size, distinct.length, JSON.stringify(glyphs));
    assert.notEqual(workflowStateGlyph({ key: "canceling" }), workflowStateGlyph({ key: "canceled" }));
    assert.notEqual(workflowStateGlyph({ key: "completed" }), workflowStateGlyph({ key: "completed", outcome: "blocked" }));
});
