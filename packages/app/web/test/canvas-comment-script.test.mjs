// Pure helpers of the canvas comment script: text normalization, the full-text
// hash, the equal-part rule, table evidence, the override window, and the
// anchor size budget. The DOM half runs in Chromium fixtures
// (test/e2e/canvas-comment-script.spec.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    CANVAS_COMMENT_SCRIPT,
    normalizeChunks,
    normalizeText,
    sha256Hex,
    headTail,
    compactCell,
    cellsEqual,
    tableEvidenceEqual,
    sameIndexMatch,
    textAnchorResult,
    overrideUsable,
    anchorBytes,
    shrinkAnchor,
    validateState,
} from "../../ui/react/src/canvas-comment-script.js";

test("normalize collapses white space runs, trims ends, and maps offsets back", () => {
    const r = normalizeChunks(["  a \n\t b", "", "c  ", " d\u00a0 e  "]);
    assert.equal(r.text, "a bc d e");
    // Every kept character points at its source chunk and offset.
    assert.deepEqual([r.node[0], r.off[0]], [0, 2]);
    assert.deepEqual([r.node[1], r.off[1]], [0, 3]); // the space stands where the run began
    assert.deepEqual([r.node[2], r.off[2]], [0, 7]);
    assert.deepEqual([r.node[3], r.off[3]], [2, 0]);
    assert.deepEqual([r.node[5], r.off[5]], [3, 1]);
    assert.equal(r.node.length, r.text.length);
    assert.equal(normalizeText("\n  Hello   world \n"), "Hello world");
    assert.equal(normalizeText("   "), "");
});

test("sha256Hex equals SHA-256 of the UTF-8 bytes", () => {
    for (const s of ["", "abc", "Grüße 漢字 🚀", "x".repeat(1000), "a\u00a0b".repeat(77)]) {
        assert.equal(sha256Hex(s), createHash("sha256").update(s, "utf8").digest("hex"), JSON.stringify(s.slice(0, 20)));
    }
});

test("headTail keeps the first and last characters of long text", () => {
    assert.equal(headTail("short", 500), "short");
    const long = "a".repeat(600) + "MIDDLE" + "b".repeat(600);
    const cut = headTail(long, 500);
    assert.equal(cut.length, 1001);
    assert.ok(cut.startsWith("a".repeat(500)) && cut.endsWith("b".repeat(500)) && cut.includes("\u2026"));
    assert.ok(headTail(long, 499).length <= 1000);
});

test("cells compare exactly, or against their compact form", () => {
    const long = "word ".repeat(40).trim();
    assert.ok(compactCell(long).length < long.length);
    assert.equal(compactCell("yes"), "yes");
    assert.ok(cellsEqual(["a", "", long], ["a", "", long]));
    assert.ok(cellsEqual(["a", "", compactCell(long)], ["a", "", long]));
    assert.ok(!cellsEqual(["a", ""], ["a"]));
    assert.ok(!cellsEqual(["a", "x"], ["a", ""]));
    assert.ok(!cellsEqual(["a", compactCell(long)], ["a", long + "!"]));
    // Only a stored cell of the compact length can stand for a long cell.
    const fake = long.slice(0, 10) + "\u2026#" + compactCell(long).slice(-12);
    assert.ok(!cellsEqual([fake], [long]));
    assert.ok(!cellsEqual([compactCell(long)], [compactCell(long).slice(0, 61)]));
});

test("table evidence needs the key, every cell, and the header at the column", () => {
    const row = { key: "#plan", cells: ["Canary", "West US 3", "Jan 6"], header: ["Stage", "Region", "Date"] };
    assert.ok(tableEvidenceEqual(undefined, undefined));
    assert.ok(!tableEvidenceEqual(row, undefined));
    assert.ok(tableEvidenceEqual(row, { ...row }));
    assert.ok(!tableEvidenceEqual(row, { ...row, key: "#other" }));
    assert.ok(!tableEvidenceEqual(row, { ...row, cells: ["Canary", "West US 3", "Jan 6–7"] }));
    const cell = { ...row, col: 2 };
    assert.ok(tableEvidenceEqual(cell, { ...row, col: 2 }));
    assert.ok(!tableEvidenceEqual(cell, { ...row, col: 1 }));
    assert.ok(!tableEvidenceEqual(cell, { ...row, col: 2, header: ["Stage", "Region", "When"] }));
    // A blank header proves nothing on its own: the cells must still match.
    assert.ok(!tableEvidenceEqual({ ...cell, header: ["", "", ""] }, { ...cell, header: ["", "", ""], cells: ["Wave 1", "East US", "Jan 6"] }));
});

test("equal parts: the count and the neighbours at the index must both match", () => {
    const same = { count: 2, index: 1, prev: "P", next: "N" };
    assert.equal(sameIndexMatch(same, [{ prev: "x", next: "P" }, { prev: "P", next: "N" }]), 1);
    // A single survivor of a former pair is not a match, even with our neighbours.
    assert.equal(sameIndexMatch(same, [{ prev: "P", next: "N" }]), -1);
    // Reordered: same count, different neighbours at the index.
    assert.equal(sameIndexMatch(same, [{ prev: "P", next: "N" }, { prev: "N", next: "" }]), -1);
    // Twins need both neighbours, even with other structural evidence.
    assert.equal(sameIndexMatch(same, [{ prev: "x", next: "P" }, { prev: "P", next: "z" }], true), -1);
    assert.equal(sameIndexMatch(undefined, [{ prev: "", next: "" }]), -1);
});

test("a unique part keeps one neighbour, or has structural evidence, to stay exact", () => {
    const one = { count: 1, index: 0, prev: "a", next: "b" };
    assert.equal(sameIndexMatch(one, [{ prev: "a", next: "b" }]), 0);
    assert.equal(sameIndexMatch(one, [{ prev: "a", next: "x" }]), 0);
    assert.equal(sameIndexMatch(one, [{ prev: "x", next: "b" }]), 0);
    // Moved next to other parts, with no other evidence: not exact.
    assert.equal(sameIndexMatch(one, [{ prev: "x", next: "y" }]), -1);
    // Full row text, or the same scope, is evidence enough.
    assert.equal(sameIndexMatch(one, [{ prev: "x", next: "y" }], true), 0);
    assert.equal(sameIndexMatch(one, [{ prev: "a", next: "b" }, { prev: "a", next: "b" }]), -1);
});

test("F-1: an empty neighbour never vouches; indistinguishable twins never match; a nested chain is one part", () => {
    // First or last child: the missing neighbour is not evidence.
    assert.equal(sameIndexMatch({ count: 1, index: 0, prev: "", next: "b" }, [{ prev: "", next: "x" }]), -1);
    assert.equal(sameIndexMatch({ count: 1, index: 0, prev: "a", next: "" }, [{ prev: "x", next: "" }]), -1);
    assert.equal(sameIndexMatch({ count: 1, index: 0, prev: "", next: "" }, [{ prev: "", next: "" }]), -1);
    assert.equal(sameIndexMatch({ count: 1, index: 0, prev: "", next: "" }, [{ prev: "", next: "" }], true), 0);
    // Two equal parts with the same nonempty neighbours: never one of them.
    const twin = { count: 2, index: 0, prev: "P", next: "N" };
    assert.equal(sameIndexMatch(twin, [{ prev: "P", next: "N" }, { prev: "P", next: "N" }]), -1);
    // Twins whose only neighbours are empty are not told apart.
    assert.equal(sameIndexMatch({ count: 2, index: 0, prev: "", next: "" }, [{ prev: "", next: "" }, { prev: "", next: "" }]), -1);
    // A part inside a wrapper with the same text (one chain) counts as one part.
    const chain = { count: 2, index: 1, prev: "", next: "" };
    const nested = [{ prev: "", next: "", chain: 0 }, { prev: "", next: "", chain: 0 }];
    assert.equal(sameIndexMatch(chain, nested, true), 1);
    assert.equal(sameIndexMatch(chain, nested), -1);
});

test("a text anchor is exact only when both points, the quote and the context match", () => {
    const ex = { status: "exact", el: "S" }, exEnd = { status: "exact", el: "E" };
    const moved = { status: "approximate", reason: "moved", el: "M" };
    const lost = { status: "lost", reason: "lost" };
    assert.deepEqual(textAnchorResult(ex, exEnd, true), { status: "exact" });
    assert.deepEqual(textAnchorResult(ex, exEnd, false), { status: "approximate", reason: "text-changed", el: "S" });
    // The end part is gone: never exact on the start part alone.
    assert.deepEqual(textAnchorResult(ex, lost, true), { status: "approximate", reason: "text-changed", el: "S" });
    assert.deepEqual(textAnchorResult(moved, exEnd, true), moved);
    assert.deepEqual(textAnchorResult(lost, exEnd, true), lost);
});

test("an override counts only inside the clear and document revisions", () => {
    const o = { anchor: { kind: "part", target: { tag: "p", id: "x" } }, rev: 6 };
    assert.ok(overrideUsable(o, { clearedRev: 0, docRev: 6 }));
    assert.ok(overrideUsable(o, { clearedRev: 6, docRev: 9 }));
    assert.ok(!overrideUsable(o, { clearedRev: 7, docRev: 9 }));
    assert.ok(!overrideUsable(o, { clearedRev: 0, docRev: 5 }));
    assert.ok(!overrideUsable(o, { clearedRev: 0 }));
    assert.ok(!overrideUsable(null, { clearedRev: 0, docRev: 6 }));
    assert.ok(!overrideUsable({ rev: 6 }, { clearedRev: 0, docRev: 6 }));
});

test("anchors shrink to 8 KB by cutting display text, then compacting cells", () => {
    const cells = Array.from({ length: 30 }, (_, i) => `cell ${i} `.repeat(30).trim());
    const target = { tag: "td", text: "t".repeat(1001), hash: "h".repeat(64), same: { count: 1, index: 0, prev: "", next: "" },
        table: { key: "#t", cells, header: cells.map((_, i) => `H${i}`), col: 3 } };
    const anchor = { kind: "text", start: { target, offset: 0 }, end: { target, offset: 4 }, prefix: "", suffix: "" };
    assert.ok(anchorBytes(anchor) > 8192);
    const small = shrinkAnchor(anchor);
    assert.ok(small && anchorBytes(small) <= 8192);
    assert.ok(cellsEqual(small.start.target.table.cells, cells));
    assert.equal(small.start.target.hash, target.hash);
    // A short anchor is left alone.
    const part = { kind: "part", target: { ...target, table: undefined, text: "abc" } };
    assert.deepEqual(shrinkAnchor(part), part);
    // Nothing can make it fit: no anchor.
    const huge = { kind: "part", target: { ...target, table: undefined, scope: { id: "x".repeat(9000), path: "" } } };
    assert.equal(shrinkAnchor(huge), null);
});

test("state validation keeps known fields and drops bad threads", () => {
    const good = { tid: "lq3k9x2a7f", anchor: { kind: "canvas" }, quote: "q", rev: 5, count: 2, open: true,
        override: { anchor: { kind: "part", target: { tag: "p", id: "a" } }, rev: 6 } };
    const s = validateState({ type: "canvas-comments-state", gen: 3, docRev: 6, on: true, canWrite: false, clearedRev: 0,
        threads: [good, { tid: "<bad>", anchor: {}, rev: 1 }, { tid: "ok2", anchor: null, rev: 1 }, { tid: "ok3", anchor: { kind: "canvas" }, rev: "x" }] });
    assert.equal(s.gen, 3);
    assert.equal(s.on, true);
    assert.equal(s.canWrite, false);
    assert.equal(s.threads.length, 1);
    assert.equal(s.threads[0].override.rev, 6);
    assert.equal(validateState({ type: "canvas-comments-state", on: true }), null); // no gen
    assert.equal(validateState({ gen: 1, on: true, threads: "x" }).threads.length, 0);
});

test("the injected script is one self-running function that cannot end its own tag", () => {
    assert.match(CANVAS_COMMENT_SCRIPT, /^<script>\(function[\s\S]*\)\(\)\.start\(window\);<\/script>$/);
    const body = CANVAS_COMMENT_SCRIPT.slice("<script>".length, -"</script>".length);
    assert.ok(!/<\/script/i.test(body) && !/<!--/.test(body));
    // It parses as a script on its own.
    assert.doesNotThrow(() => new Function(body));
});
