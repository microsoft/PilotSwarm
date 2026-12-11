// The canvas comment script. The portal adds CANVAS_COMMENT_SCRIPT to the
// session canvas frame, after the doctype and before the page's own scripts.
// It does nothing until the portal sends "canvas-comments-state". Then it
// finds commentable parts, shows the round buttons and the thread markers,
// resolves thread anchors, and posts hints to the portal:
//
//   portal -> page  canvas-comments-state   { gen, docRev, on, canWrite, clearedRev, threads }
//   page -> portal  canvas-comment-target   { gen, anchor, quote, rect }
//   page -> portal  canvas-comment-open     { gen, tid }
//   page -> portal  canvas-comment-resolved { gen, results: [{ tid, status, reason, rect }] }
//
// It never receives comment text. It changes the page DOM in two ways only:
// one <ps-comments> host with a closed shadow root, and one style element for
// the text highlights. It calls preventDefault only on its own buttons and on
// the arrow keys, Enter and Esc while its part picker is open.
//
// canvasCommentKit() holds everything. The script string is its source, so it
// must not use any name from this module's scope. The pure helpers are also
// exported for Node tests.

export function canvasCommentKit() {
    "use strict";

    const PART_SELECTOR = "p,h1,h2,h3,h4,h5,h6,li,tr,td,th,pre,blockquote,figure";
    const STATIC_TAGS = { p: 1, h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, li: 1, tr: 1, td: 1, th: 1, pre: 1, blockquote: 1, figure: 1 };
    // Generic blocks. A block is a part when it is a leaf (it holds text and
    // no smaller block or part inside it holds text), or a named region.
    const BLOCK_TAGS = { div: 1, section: 1, article: 1, aside: 1, header: 1, footer: 1, main: 1, nav: 1, figcaption: 1, dt: 1, dd: 1, summary: 1 };
    // Controls: native ones, editable and inert areas, and interactive ARIA
    // roles. Hover stops at a control and never walks up past it.
    const CONTROL_TAGS = { button: 1, input: 1, select: 1, textarea: 1, label: 1, summary: 1 };
    const CONTROL_ROLES = {
        button: 1, link: 1, checkbox: 1, radio: 1, switch: 1, tab: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1,
        option: 1, slider: 1, spinbutton: 1, textbox: 1, searchbox: 1, combobox: 1, treeitem: 1, scrollbar: 1,
    };
    const SPACE_RUN = /[\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g;
    const NON_SPACE = /[^\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
    const PICKER_MAX = 1000;
    const MARKER_MAX = 200;
    const LABEL_MAX = 500;
    const CLASSES_MAX = 512;
    const SVG_NS = "http://www.w3.org/2000/svg";
    const HTML_NS = "http://www.w3.org/1999/xhtml";
    const SKIP_TEXT = { script: 1, style: 1, noscript: 1, template: 1, textarea: 1, "ps-comments": 1 };
    const HOST_TAG = "ps-comments";
    const HIGHLIGHT = "ps-comments";
    const MAX_ANCHOR_BYTES = 8192;
    const MAX_QUOTE = 1000;
    const TEXT_HALF = 500;
    const QUOTE_HALF = 499;
    const AFFIX = 32;
    const CELL_MAX = 64;
    const MAX_THREADS = 500;
    const RESOLVE_MS = 250;
    const SELECTION_MS = 150;
    const POST_LIMIT = 20;
    const REPAIR_MS = 1000;
    const REPAIR_MAX = 5;
    const BTN = 28;
    const GAP = 6;

    // ---- Pure helpers -------------------------------------------------------

    function isSpaceCode(c) {
        if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
        if (c < 160) return false;
        return c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029
            || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
    }

    // White space runs become one space; the ends are trimmed. node[i] and
    // off[i] give the source chunk and offset of normalized character i.
    function normalizeChunks(chunks) {
        const out = [];
        const node = [];
        const off = [];
        let pend = -1;
        let pendOff = 0;
        for (let k = 0; k < chunks.length; k++) {
            const d = chunks[k];
            for (let j = 0; j < d.length; j++) {
                if (isSpaceCode(d.charCodeAt(j))) {
                    if (out.length && pend < 0) { pend = k; pendOff = j; }
                    continue;
                }
                if (pend >= 0) { out.push(" "); node.push(pend); off.push(pendOff); pend = -1; }
                out.push(d[j]); node.push(k); off.push(j);
            }
        }
        return { text: out.join(""), node, off };
    }

    // The same result as normalizeChunks(...).text, without the offset maps.
    function normalizeText(s) {
        let t = String(s == null ? "" : s).replace(SPACE_RUN, " ");
        if (t.charCodeAt(0) === 32) t = t.slice(1);
        if (t.charCodeAt(t.length - 1) === 32) t = t.slice(0, -1);
        return t;
    }

    // SHA-256 runs synchronously: resolution reads the DOM and decides in one
    // pass, so a DOM change cannot land between hashing and deciding. It also
    // works in frames that are not a secure context, where crypto.subtle is
    // missing.
    const K = new Uint32Array(64);
    (function initK() {
        let n = 2;
        let i = 0;
        while (i < 64) {
            let prime = true;
            for (let f = 2; f * f <= n; f++) if (n % f === 0) { prime = false; break; }
            if (prime) {
                K[i++] = Math.floor((Math.cbrt(n) % 1) * 4294967296) >>> 0;
            }
            n++;
        }
    })();

    function utf8(s) {
        if (typeof TextEncoder === "function") return new TextEncoder().encode(s);
        const b = unescape(encodeURIComponent(s));
        const a = new Uint8Array(b.length);
        for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
        return a;
    }

    function sha256Hex(str) {
        const msg = utf8(String(str));
        const len = msg.length;
        const total = ((len + 9 + 63) >> 6) << 6;
        const buf = new Uint8Array(total);
        buf.set(msg);
        buf[len] = 0x80;
        const bits = len * 8;
        const dv = new DataView(buf.buffer);
        dv.setUint32(total - 8, Math.floor(bits / 4294967296));
        dv.setUint32(total - 4, bits >>> 0);
        const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
        const W = new Uint32Array(64);
        for (let p = 0; p < total; p += 64) {
            for (let t = 0; t < 16; t++) W[t] = dv.getUint32(p + t * 4);
            for (let t = 16; t < 64; t++) {
                const a = W[t - 15];
                const b = W[t - 2];
                const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
                const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
                W[t] = (W[t - 16] + s0 + W[t - 7] + s1) >>> 0;
            }
            let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
            for (let t = 0; t < 64; t++) {
                const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
                const ch = (e & f) ^ (~e & g);
                const t1 = (h + S1 + ch + K[t] + W[t]) >>> 0;
                const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
                const mj = (a & b) ^ (a & c) ^ (b & c);
                const t2 = (S0 + mj) >>> 0;
                h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
            }
            H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
        }
        let hex = "";
        for (let i = 0; i < 8; i++) hex += (H[i] >>> 0).toString(16).padStart(8, "0");
        return hex;
    }

    const hashCache = new Map();
    function hashOf(text) {
        let h = hashCache.get(text);
        if (h === undefined) {
            if (hashCache.size > 4000) hashCache.clear();
            h = sha256Hex(text);
            hashCache.set(text, h);
        }
        return h;
    }

    function headTail(s, half) {
        s = String(s);
        if (s.length <= half * 2 + 1) return s;
        return s.slice(0, half) + "\u2026" + s.slice(s.length - half);
    }

    // A long cell keeps its start and a short hash of the whole cell. Only an
    // anchor over 8 KB uses this form; comparison accepts both forms.
    function compactCell(c) {
        c = String(c);
        if (c.length <= CELL_MAX) return c;
        return c.slice(0, CELL_MAX - 16) + "\u2026#" + sha256Hex(c).slice(0, 12);
    }

    // A compact cell has exactly the compact length and stands only for a
    // live cell longer than CELL_MAX.
    function cellEqual(stored, live) {
        if (stored === live) return true;
        return typeof stored === "string" && typeof live === "string" && live.length > CELL_MAX
            && stored.length === CELL_MAX - 16 + 14 && stored === compactCell(live);
    }

    function cellsEqual(stored, live) {
        if (!Array.isArray(stored) || !Array.isArray(live) || stored.length !== live.length) return false;
        for (let i = 0; i < stored.length; i++) if (!cellEqual(stored[i], live[i])) return false;
        return true;
    }

    function tableEvidenceEqual(stored, live) {
        if (!stored && !live) return true;
        if (!stored || !live) return false;
        if (stored.key !== live.key || !cellsEqual(stored.cells, live.cells)) return false;
        const sc = stored.col;
        if (sc === undefined || sc === null) return live.col === undefined || live.col === null;
        if (sc !== live.col) return false;
        const sh = Array.isArray(stored.header) ? stored.header[sc] : undefined;
        const lh = Array.isArray(live.header) ? live.header[sc] : undefined;
        return cellEqual(sh === undefined ? "" : sh, lh === undefined ? "" : lh);
    }

    // Step 2 of the resolution order, over the candidates in the captured
    // scope. Equal parts must number exactly same.count. A neighbour counts
    // as evidence only when it exists ("" is none). A unique part must keep one
    // neighbour, or carry other structural evidence (full row text, the same
    // scope id, or the same path as an only child). Twins (count 2 or
    // more) must keep both neighbours at same.index, so a single survivor of
    // a former pair is never a match; two twins that no neighbour tells apart
    // never match. Candidates nested in each other with the same text (a part
    // in a wrapper) share a chain and count as one part for these rules.
    function sameIndexMatch(same, live, evidence) {
        if (!same || typeof same.count !== "number" || typeof same.index !== "number") return -1;
        if (!Array.isArray(live) || live.length !== same.count) return -1;
        const c = live[same.index];
        if (!c) return -1;
        const has = (h) => typeof h === "string" && h.length > 0;
        if (same.count === 1) return evidence || (has(c.prev) && c.prev === same.prev) || (has(c.next) && c.next === same.next) ? 0 : -1;
        if (c.prev !== same.prev || c.next !== same.next) return -1;
        const chainOf = (x, i) => (typeof x.chain === "number" ? x.chain : i);
        const chain = chainOf(c, same.index);
        let apart = false;
        for (let i = 0; i < live.length; i++) {
            const o = live[i];
            if (chainOf(o, i) === chain) continue;
            apart = true;
            if (o.prev === c.prev && o.next === c.next) return -1;
        }
        if (!apart && evidence) return same.index;
        return has(c.prev) || has(c.next) ? same.index : -1;
    }

    // The whole result of a text anchor from its two point results.
    function textAnchorResult(start, end, textMatches) {
        if (start.status === "exact" && end.status === "exact") {
            return textMatches ? { status: "exact" } : { status: "approximate", reason: "text-changed", el: start.el };
        }
        if (start.status === "exact") return { status: "approximate", reason: "text-changed", el: start.el };
        return start;
    }

    function finite(n) {
        return typeof n === "number" && isFinite(n);
    }

    function overrideUsable(override, ctx) {
        if (!override || typeof override !== "object" || !override.anchor || typeof override.anchor !== "object") return false;
        if (!finite(override.rev) || !ctx || !finite(ctx.docRev)) return false;
        const cleared = finite(ctx.clearedRev) ? ctx.clearedRev : 0;
        return override.rev >= cleared && override.rev <= ctx.docRev;
    }

    function anchorBytes(anchor) {
        return utf8(JSON.stringify(anchor)).length;
    }

    function mapTargets(anchor, fn) {
        if (anchor.kind === "part") return { ...anchor, target: fn(anchor.target) };
        if (anchor.kind === "text") {
            return { ...anchor, start: { ...anchor.start, target: fn(anchor.start.target) }, end: { ...anchor.end, target: fn(anchor.end.target) } };
        }
        return anchor;
    }

    // Keep an anchor within 8 KB. Display text goes first, then long cells
    // become their compact form, then the context. The hash and the cell
    // evidence stay comparable. Returns null when nothing fits.
    function shrinkAnchor(anchor) {
        if (!anchor) return null;
        if (anchorBytes(anchor) <= MAX_ANCHOR_BYTES) return anchor;
        const steps = [
            (a) => mapTargets(a, (t) => ({ ...t, text: headTail(t.text || "", 100) })),
            (a) => mapTargets(a, (t) => (t.table ? { ...t, table: { ...t.table, cells: t.table.cells.map(compactCell), header: (t.table.header || []).map(compactCell) } } : t)),
            (a) => (a.kind === "text" ? { ...a, prefix: String(a.prefix || "").slice(-8), suffix: String(a.suffix || "").slice(0, 8) } : a),
            (a) => mapTargets(a, (t) => ({ ...t, text: headTail(t.text || "", 20) })),
        ];
        let a = anchor;
        for (const step of steps) {
            a = step(a);
            if (anchorBytes(a) <= MAX_ANCHOR_BYTES) return a;
        }
        return null;
    }

    function validId(v) {
        return typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
    }

    function validGen(v) {
        return finite(v) || (typeof v === "string" && v.length > 0 && v.length <= 64);
    }

    // The state is a hint from the portal. Keep known fields of known shape.
    function validateState(d) {
        if (!d || typeof d !== "object" || !validGen(d.gen)) return null;
        const threads = [];
        const list = Array.isArray(d.threads) ? d.threads : [];
        for (let i = 0; i < list.length && threads.length < MAX_THREADS; i++) {
            const t = list[i];
            if (!t || typeof t !== "object" || !validId(t.tid)) continue;
            if (!t.anchor || typeof t.anchor !== "object" || typeof t.anchor.kind !== "string") continue;
            if (!finite(t.rev)) continue;
            const o = t.override && typeof t.override === "object" && t.override.anchor && typeof t.override.anchor === "object" && finite(t.override.rev)
                ? { anchor: t.override.anchor, rev: t.override.rev } : null;
            threads.push({
                tid: t.tid,
                anchor: t.anchor,
                quote: typeof t.quote === "string" ? t.quote.slice(0, MAX_QUOTE) : null,
                rev: t.rev,
                override: o,
                count: finite(t.count) ? Math.max(0, Math.floor(t.count)) : 1,
                open: t.open !== false,
            });
        }
        return {
            gen: d.gen,
            docRev: finite(d.docRev) ? d.docRev : null,
            on: d.on === true,
            canWrite: d.canWrite === true,
            clearedRev: finite(d.clearedRev) ? d.clearedRev : 0,
            threads,
        };
    }

    // ---- DOM: text and parts --------------------------------------------------

    let epoch = null;
    let builds = 0;
    function cache() {
        if (!epoch) epoch = { text: new WeakMap(), table: new WeakMap(), header: new WeakMap(), svgKey: new WeakMap(), index: null };
        return epoch;
    }
    // The page changed: the index and the text summaries are built again on
    // their next use. Layout changes (resize, scroll) never call this.
    function invalidate() {
        epoch = null;
    }

    function textNodesUnder(root) {
        const doc = root.ownerDocument || root;
        const nodes = [];
        if (root.nodeType === 3) { nodes.push(root); return nodes; }
        const walker = doc.createTreeWalker(root, 1 | 4, {
            acceptNode(n) {
                if (n.nodeType === 1) return SKIP_TEXT[String(n.localName).toLowerCase()] ? 2 : 3;
                return 1;
            },
        });
        for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
        return nodes;
    }

    // The normalized text of an element. The offset maps are built only when
    // a range needs them, and the hash only when it is compared.
    // A subtree without script, style or other skipped elements reads its
    // text natively; the text nodes are listed only when a range needs them.
    function textBase(el) {
        const c = cache();
        let info = c.text.get(el);
        if (!info) {
            const r = el.nodeType === 1 && c.index && c.index.doc === el.ownerDocument ? c.index.rec.get(el) : undefined;
            if (r && !r.skipIn) {
                info = { nodes: null, el, text: normalizeText(el.textContent), hash: null, map: null };
            } else {
                const nodes = textNodesUnder(el);
                let raw = "";
                for (const n of nodes) raw += n.data;
                info = { nodes, el, text: normalizeText(raw), hash: null, map: null };
            }
            c.text.set(el, info);
        }
        return info;
    }

    function textNodes(el) {
        const info = textBase(el);
        if (!info.nodes) info.nodes = textNodesUnder(el);
        return info.nodes;
    }

    function textInfo(el) {
        const info = textBase(el);
        if (info.hash === null) info.hash = hashOf(info.text);
        return info;
    }

    function normMap(el) {
        const info = textBase(el);
        if (!info.map) info.map = normalizeChunks(textNodes(el).map((n) => n.data));
        return info.map;
    }

    function isSvgPart(el) {
        return el.namespaceURI === SVG_NS && el.hasAttribute("data-part");
    }

    function isOuterSvg(el) {
        return el.localName === "svg" && !(el.parentElement && el.parentElement.closest("svg"));
    }

    function roleOf(el) {
        const r = String(el.getAttribute("role") || "").trim().toLowerCase();
        return r.length <= 64 ? r : "";
    }

    function editableOrInert(el) {
        if (el.hasAttribute("inert")) return true;
        const ce = el.getAttribute("contenteditable");
        return ce !== null && String(ce).toLowerCase() !== "false";
    }

    function isControl(el) {
        const tag = el.localName;
        if (el.namespaceURI === HTML_NS && CONTROL_TAGS[tag]) return true;
        if (tag === "a" && (el.hasAttribute("href") || el.hasAttribute("xlink:href"))) return true;
        const role = roleOf(el).split(/\s+/)[0];
        if (role && CONTROL_ROLES[role]) return true;
        return editableOrInert(el);
    }

    function isHiddenSelf(el) {
        return el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true";
    }

    function ariaLabel(el) {
        const l = normalizeText(el.getAttribute("aria-label") || "");
        return l.length <= LABEL_MAX ? l : "";
    }

    function labelledText(el) {
        const ids = String(el.getAttribute("aria-labelledby") || "").trim();
        if (!ids) return "";
        const doc = el.ownerDocument;
        const out = [];
        for (const id of ids.split(/\s+/)) {
            const t = doc.getElementById(id);
            if (t && t !== el) { const s = normalizeText(t.textContent); if (s) out.push(s); }
        }
        return out.join(" ");
    }

    function classesOf(el) {
        const raw = String(el.getAttribute("class") || "").trim();
        if (!raw) return "";
        const s = Array.from(new Set(raw.split(SPACE_RUN))).sort().join(" ");
        return s.length <= CLASSES_MAX ? s : "";
    }

    // Static parts: the HTML blocks of PART_SELECTOR, any element with
    // data-part, an svg label (<text>) and a whole diagram (an svg with no svg
    // around it). They do not depend on the rest of the page.
    function isStaticPart(el, inSvg) {
        if (el.hasAttribute("data-part")) return true;
        if (el.namespaceURI === HTML_NS) return !!STATIC_TAGS[el.localName];
        if (el.namespaceURI === SVG_NS) return el.localName === "text" || (el.localName === "svg" && (inSvg === undefined ? isOuterSvg(el) : !inSvg));
        return false;
    }

    // The index: one walk of the page per DOM change. It holds, for every
    // element, whether its subtree holds text, whether a smaller block or part
    // inside it holds text, whether it is in a control or hidden, and whether
    // it is a part. It depends on tags, attributes and text only, never on
    // layout or computed style, so it is the same at every width. Hidden
    // elements stay in it: only the buttons skip them.
    function index(doc) {
        const c = cache();
        if (c.index && c.index.doc === doc) return c.index;
        builds++;
        const idx = { doc, rec: new WeakMap(), parts: [], pool: new Map(), byText: new Map(), ids: new Map(), labels: new Map(), dataParts: [], controls: [], under: new WeakMap() };
        c.index = idx;
        const root = doc.documentElement;
        if (!root) return idx;
        const order = [];
        const push = (map, key, el) => { const a = map.get(key); if (a) a.push(el); else map.set(key, [el]); };
        const visit = (el, p) => {
            const rec = {
                el, parent: p, txt: false, content: false,
                ctl: isControl(el),
                inCtl: !!p && (p.inCtl || p.ctl),
                hidden: (!!p && p.hidden) || isHiddenSelf(el),
                inSvg: !!p && (p.inSvg || p.el.localName === "svg"),
                block: el.namespaceURI === HTML_NS && !!BLOCK_TAGS[el.localName],
                stat: false, part: false, skipIn: false,
            };
            rec.stat = isStaticPart(el, rec.inSvg);
            for (let ch = el.firstChild; ch; ch = ch.nextSibling) {
                if (ch.nodeType === 3) { if (!rec.txt && NON_SPACE.test(ch.data)) rec.txt = true; }
                else if (ch.nodeType === 1 && SKIP_TEXT[String(ch.localName).toLowerCase()]) rec.skipIn = true;
            }
            idx.rec.set(el, rec);
            order.push(rec);
            if (rec.ctl && !rec.inCtl) idx.controls.push(el);
            const label = ariaLabel(el);
            if (label) push(idx.labels, label, el);
            if (el.hasAttribute("data-part")) idx.dataParts.push(el);
        };
        // Keys are counted on every element, also inside skipped ones.
        for (const el of doc.querySelectorAll("[id]")) if (el.id) push(idx.ids, el.id, el);
        visit(root, null);
        const walker = doc.createTreeWalker(root, 1, {
            acceptNode(n) { return SKIP_TEXT[String(n.localName).toLowerCase()] ? 2 : 1; },
        });
        for (let n = walker.nextNode(); n; n = walker.nextNode()) visit(n, idx.rec.get(n.parentNode) || null);
        // Children come after their parent, so a reverse pass folds each
        // child into its parent. A control keeps its subtree to itself.
        for (let i = order.length - 1; i > 0; i--) {
            const r = order[i];
            const p = r.parent;
            if (!p) continue;
            // A control keeps its text to itself: a wrapper around a button
            // is not a leaf for the button's label.
            if (r.txt && !r.ctl) p.txt = true;
            if (r.skipIn) p.skipIn = true;
            if (!r.ctl && (r.content || ((r.stat || r.block) && r.txt))) p.content = true;
        }
        for (const r of order) {
            const el = r.el;
            if (r.stat) r.part = true;
            else if (r.block && !r.inCtl && !editableOrInert(el)) {
                r.part = (r.txt && !r.content) || !!ariaLabel(el) || !!labelledText(el);
            }
            if (r.part) idx.parts.push(el);
            // The pool for anonymous matching: every block, part or not, so a
            // card that grew is still counted and a new inner leaf never
            // stands in for it.
            if (r.block || (r.part && !el.hasAttribute("data-part"))) push(idx.pool, el.localName, el);
        }
        return idx;
    }

    function recOf(el) {
        return el && el.nodeType === 1 ? index(el.ownerDocument).rec.get(el) : undefined;
    }

    // One classifier for hover, the picker and selection capture.
    function isPart(el) {
        if (!el || el.nodeType !== 1) return false;
        const r = recOf(el);
        if (r) return r.part;
        return isStaticPart(el);
    }

    function partOf(node) {
        for (let n = node && node.nodeType === 1 ? node : node && node.parentNode; n && n.nodeType === 1; n = n.parentNode) {
            if (isPart(n)) return n;
        }
        return null;
    }

    // The part a pointer over this node may comment on. A control on the
    // way up stops the walk; a part in a control, in an editable or inert
    // area, or in a hidden subtree gets no button.
    function hoverPartOf(node) {
        for (let n = node && node.nodeType === 1 ? node : node && node.parentNode; n && n.nodeType === 1; n = n.parentNode) {
            const r = recOf(n);
            if (r ? r.ctl : isControl(n)) return null;
            if (r ? r.part : isStaticPart(n)) {
                if (r ? r.inCtl || r.hidden : !!n.closest("[hidden],[aria-hidden=true],[inert]")) return null;
                return n;
            }
        }
        return null;
    }

    // A part the keyboard picker may reach: summary and custom controls too,
    // but not parts inside controls, editable areas or hidden subtrees.
    function pickable(el) {
        const r = recOf(el);
        return !!r && r.part && !r.inCtl && !r.hidden && !editableOrInert(el);
    }

    // A node in a control, or in an editable or inert area. Hover, the
    // selection button and button placement stop there.
    function inControl(node) {
        for (let n = node && node.nodeType === 1 ? node : node && node.parentNode; n && n.nodeType === 1; n = n.parentNode) {
            const r = recOf(n);
            if (r) return r.ctl || r.inCtl;
            if (isControl(n)) return true;
        }
        return false;
    }

    // The outermost controls (and editable or inert areas) inside a part,
    // from the index. Kept until the next page change.
    function controlsUnder(el) {
        const idx = index(el.ownerDocument);
        let list = idx.under.get(el);
        if (!list) {
            list = idx.controls.filter((c) => c !== el && el.contains(c));
            idx.under.set(el, list);
        }
        return list;
    }

    // A named region (or data-part box) that holds smaller parts. Hover
    // offers it only over its own text.
    function broadPart(el) {
        const r = recOf(el);
        return !!r && r.part && r.content && el.namespaceURI === HTML_NS && (r.block || el.hasAttribute("data-part"));
    }

    // Whether the point is over a text node that is a direct child of el.
    function overOwnText(el, x, y) {
        if (!el || el.nodeType !== 1) return false;
        const range = el.ownerDocument.createRange();
        for (let ch = el.firstChild; ch; ch = ch.nextSibling) {
            if (ch.nodeType !== 3 || !NON_SPACE.test(ch.data)) continue;
            range.selectNodeContents(ch);
            for (const q of range.getClientRects()) if (x >= q.left && x <= q.right && y >= q.top && y <= q.bottom) return true;
        }
        return false;
    }

    // The part a pointer at (x, y) over this element may comment on.
    function pointerPart(target, x, y) {
        const el = hoverPartOf(target);
        if (!el || !broadPart(el)) return el;
        return overOwnText(target && target.nodeType === 1 ? target : target && target.parentElement, x, y) ? el : null;
    }

    // Whether an element is rendered visible now. Identity ignores this;
    // markers, highlights and commits use it.
    function renderedVisible(el) {
        if (!el || el.nodeType !== 1 || !el.isConnected) return false;
        try {
            if (typeof el.checkVisibility === "function" && !el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true })) return false;
            const view = el.ownerDocument.defaultView;
            const cs = view && view.getComputedStyle ? view.getComputedStyle(el) : null;
            if (cs && (cs.display === "none" || cs.visibility !== "visible")) return false;
        } catch (err) { /* keep the rectangle test */ }
        const r = el.getBoundingClientRect();
        return r.width > 0 || r.height > 0;
    }

    // A part a button or the picker may still comment on when it is used.
    function eligible(el) {
        return !!el && el.isConnected && pickable(el) && renderedVisible(el);
    }

    function allParts(doc) {
        return index(doc).parts;
    }

    function inEditable(node) {
        const el = node && (node.nodeType === 1 ? node : node.parentElement);
        if (!el) return false;
        if (el.isContentEditable) return true;
        return !!el.closest("input,textarea,select,[contenteditable]:not([contenteditable=false]),[inert]");
    }

    // Where a part is: its nearest ancestor with an id and the path to it
    // from there, or, with no such ancestor, its path from the root element
    // and an empty id. An anonymous part is matched only inside this scope.
    function scopeOf(el) {
        const doc = el.ownerDocument;
        const path = [];
        for (let n = el; n && n !== doc.documentElement; n = n.parentElement) {
            const p = n.parentElement;
            if (!p) break;
            let i = 0;
            for (let s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === n.localName) i++;
            path.unshift(n.localName + ":" + i);
            if (p.id) return { id: p.id, path: path.join("/") };
        }
        return path.length ? { id: "", path: path.join("/") } : null;
    }

    function parentPath(path) {
        const s = String(path || "");
        const i = s.lastIndexOf("/");
        return i < 0 ? "" : s.slice(0, i);
    }

    // Whether a live element lies in a captured scope: under the same unique
    // id, or, without an id, in the same parent (same path from the root).
    // An anchor without a scope means no ancestor had an id.
    function inScope(doc, el, scope) {
        const sc = scopeOf(el);
        if (!scope || typeof scope !== "object") return !sc || !sc.id;
        if (scope.id) return !!sc && sc.id === scope.id && !!scopeElement(doc, scope);
        return !!sc && !sc.id && parentPath(sc.path) === parentPath(scope.path);
    }

    function svgPartKey(el) {
        if (!isSvgPart(el)) return null;
        const svg = el.localName === "svg" && !el.ownerSVGElement ? el : (el.closest("svg") || el.ownerSVGElement);
        // An svg without an id is named by the set of its part names, not by
        // its position: a chart inserted before it must not take its place.
        let key = "";
        if (svg && svg.id) key = "#" + svg.id;
        else if (svg) {
            const c = cache();
            key = c.svgKey.get(svg);
            if (key === undefined) {
                const names = Array.prototype.map.call(svg.querySelectorAll("[data-part]"), (x) => x.getAttribute("data-part"));
                if (svg.hasAttribute("data-part")) names.push(svg.getAttribute("data-part"));
                key = "$" + hashOf(names.sort().join("\n")).slice(0, 16);
                c.svgKey.set(svg, key);
            }
        }
        return { svg: key, name: el.getAttribute("data-part") };
    }

    // The name of a data-part part. An HTML part is named within its nearest
    // ancestor with an id; its own id, if any, identifies it first.
    function partKey(el) {
        if (!el.hasAttribute("data-part")) return null;
        if (el.namespaceURI === SVG_NS) return svgPartKey(el);
        let scope = "";
        for (let n = el.parentElement; n; n = n.parentElement) if (n.id) { scope = "#" + n.id; break; }
        return { svg: "html" + scope, name: el.getAttribute("data-part") };
    }

    function samePart(a, b) {
        return !!a && !!b && a.svg === b.svg && a.name === b.name;
    }

    function rowOf(el) {
        if (el.localName === "tr") return el;
        if ((el.localName === "td" || el.localName === "th") && el.parentElement && el.parentElement.localName === "tr") return el.parentElement;
        return null;
    }

    function headerOf(table) {
        const c = cache();
        let h = c.header.get(table);
        if (!h) {
            let row = table.tHead && table.tHead.rows[0];
            if (!row) {
                const first = table.rows[0];
                if (first && first.cells.length && Array.prototype.every.call(first.cells, (x) => x.localName === "th")) row = first;
            }
            const cells = row ? Array.prototype.map.call(row.cells, (x) => textInfo(x).text) : [];
            // One label per logical column, so column spans line up.
            const byCol = [];
            if (row) for (const x of row.cells) for (let k = 0; k < Math.max(1, x.colSpan || 1); k++) byCol.push(textInfo(x).text);
            h = { cells, byCol, key: table.id ? "#" + table.id : "h:" + hashOf(cells.join("\t")) };
            c.header.set(table, h);
        }
        return h;
    }

    function tableOf(el) {
        const c = cache();
        if (c.table.has(el)) return c.table.get(el);
        let t;
        const row = el.namespaceURI === HTML_NS ? rowOf(el) : null;
        const table = row && row.closest("table");
        if (table) {
            const h = headerOf(table);
            // header[i] is the label over cell i of this row.
            const header = [];
            let at = 0;
            for (const x of row.cells) {
                header.push(h.byCol[at] === undefined ? "" : h.byCol[at]);
                at += Math.max(1, x.colSpan || 1);
            }
            t = { key: h.key, cells: Array.prototype.map.call(row.cells, (x) => textInfo(x).text), header };
            if (el !== row) t.col = el.cellIndex;
        }
        c.table.set(el, t);
        return t;
    }

    // A missing neighbour is "". A neighbour without text is named by its
    // tag, so a shape next to an svg label still counts.
    function neighborHash(el, dir) {
        const row = el.localName === "td" || el.localName === "th" ? rowOf(el) : null;
        const base = row || el;
        const sib = dir < 0 ? base.previousElementSibling : base.nextElementSibling;
        if (!sib) return "";
        const info = textInfo(sib);
        return info.text ? info.hash : "<" + sib.localName;
    }

    // A stored text without the head-tail mark is the whole text, so a
    // different live text cannot have the same hash: skip the hash.
    function mayEqual(stored, live) {
        return typeof stored !== "string" || stored === live || stored.indexOf("\u2026") >= 0;
    }

    // Parts with the same tag and text: the data-part parts of one name, or
    // the anonymous pool (every block, and the other parts without data-part)
    // inside the captured scope. Capture passes the full text, and a stored
    // text without the head-tail mark is full too: both look up the text
    // bucket, so only parts with that exact text are hashed.
    function candidates(doc, tag, hash, table, part, text, opts) {
        const idx = index(doc);
        const o = opts || {};
        const out = [];
        let list;
        if (part) list = idx.dataParts;
        else if (typeof text === "string" && (o.full || text.indexOf("\u2026") < 0)) list = textBucket(idx, tag).get(text) || [];
        else list = idx.pool.get(tag) || [];
        for (const el of list) {
            if (el.localName !== tag) continue;
            if (part ? !samePart(part, partKey(el)) : el.hasAttribute("data-part")) continue;
            if (!o.full && !mayEqual(text, textBase(el).text)) continue;
            if (textInfo(el).hash !== hash) continue;
            if (!tableEvidenceEqual(table, tableOf(el))) continue;
            if (!part && o.bound && !inScope(doc, el, o.scope)) continue;
            out.push(el);
        }
        return out;
    }

    // The chain of each candidate: the index of the outermost candidate that
    // holds it (candidates come in document order), or its own index.
    function chains(live) {
        const at = new Map();
        live.forEach((el, i) => at.set(el, i));
        return live.map((el, i) => {
            let top = i;
            for (let n = el.parentElement; n; n = n.parentElement) if (at.has(n)) top = at.get(n);
            return top;
        });
    }

    // The anonymous pool of one tag, by normalized text. Built once per
    // index, on first use.
    function textBucket(idx, tag) {
        let b = idx.byText.get(tag);
        if (!b) {
            b = new Map();
            for (const el of idx.pool.get(tag) || []) {
                const t = textBase(el).text;
                const a = b.get(t);
                if (a) a.push(el); else b.set(t, [el]);
            }
            idx.byText.set(tag, b);
        }
        return b;
    }

    function scopeElement(doc, scope) {
        if (!scope || typeof scope.id !== "string" || !scope.id) return null;
        const els = index(doc).ids.get(scope.id);
        return els && els.length === 1 ? els[0] : null;
    }

    // Elements with this aria-label inside the scope (or the page).
    function labelled(doc, label, within, tag) {
        const els = index(doc).labels.get(label) || [];
        return els.filter((e) => (!tag || e.localName === tag) && (!within || within.contains(e)));
    }

    function captureTarget(el) {
        const doc = el.ownerDocument;
        const info = textInfo(el);
        const t = { tag: el.localName };
        if (el.id) t.id = el.id;
        const scope = scopeOf(el);
        if (scope) t.scope = scope;
        const part = partKey(el);
        if (part) t.part = part;
        t.text = headTail(info.text, TEXT_HALF);
        t.hash = info.hash;
        const table = tableOf(el);
        if (table) t.table = table;
        // Supporting evidence. A label counts only when no other element in
        // the same scope has it.
        const role = roleOf(el);
        if (role) t.role = role;
        const label = ariaLabel(el);
        if (label && labelled(doc, label, scope ? scopeElement(doc, scope) : null).length === 1) t.label = label;
        const classes = classesOf(el);
        if (classes) t.classes = classes;
        const same = candidates(doc, t.tag, t.hash, table, part, info.text, { bound: true, scope: scope || null, full: true });
        t.same = { count: same.length, index: same.indexOf(el), prev: neighborHash(el, -1), next: neighborHash(el, 1) };
        return t;
    }

    // DOM boundary point -> normalized offset in the part's text.
    function normOffset(el, container, offset) {
        const nodes = textNodes(el);
        let k = -1;
        let j = 0;
        if (container.nodeType === 3) {
            k = nodes.indexOf(container);
            j = offset;
        }
        if (k < 0) {
            // An element boundary, or a text node we skip: the first text node
            // at or after the boundary.
            const doc = el.ownerDocument;
            const probe = doc.createRange();
            probe.setStart(container, container.nodeType === 3 ? Math.min(offset, container.data.length) : offset);
            k = nodes.length;
            j = 0;
            for (let i = 0; i < nodes.length; i++) {
                if (probe.comparePoint(nodes[i], 0) >= 0 && !(container.nodeType === 3 && nodes[i] === container)) { k = i; break; }
            }
        }
        const map = normMap(el);
        let n = 0;
        while (n < map.node.length && (map.node[n] < k || (map.node[n] === k && map.off[n] < j))) n++;
        return n;
    }

    // Normalized offset -> DOM point. A start point sits before character i;
    // an end point sits right after character i - 1.
    function domPoint(el, i, isEnd) {
        const map = normMap(el);
        if (!map.node.length) return { node: el, offset: 0 };
        if (isEnd && i > 0) {
            const at = Math.min(i, map.node.length) - 1;
            return { node: textNodes(el)[map.node[at]], offset: map.off[at] + 1 };
        }
        if (i >= map.node.length) {
            const at = map.node.length - 1;
            return { node: textNodes(el)[map.node[at]], offset: map.off[at] + 1 };
        }
        return { node: textNodes(el)[map.node[i]], offset: map.off[i] };
    }

    function rangeBetween(doc, startEl, so, endEl, eo) {
        const s = domPoint(startEl, so, false);
        const e = domPoint(endEl, eo, true);
        const r = doc.createRange();
        try {
            r.setStart(s.node, s.offset);
            r.setEnd(e.node, e.offset);
        } catch (err) {
            return null;
        }
        if (r.collapsed && (startEl !== endEl || so !== eo)) return null;
        return r;
    }

    function rangeText(range) {
        const root = range.commonAncestorContainer;
        const nodes = textNodesUnder(root.nodeType === 3 ? root.parentNode || root : root);
        const chunks = [];
        for (const n of nodes) {
            if (!range.intersectsNode(n)) continue;
            let s = 0;
            let e = n.data.length;
            if (n === range.startContainer) s = range.startOffset;
            if (n === range.endContainer) e = range.endOffset;
            if (e > s) chunks.push(n.data.slice(s, e));
        }
        if (root.nodeType === 3 && !chunks.length) chunks.push(root.data.slice(range.startOffset, range.endOffset));
        return normalizeText(chunks.join(""));
    }

    function quoteOf(text) {
        return headTail(text, QUOTE_HALF);
    }

    // What a part comment quotes. A whole svg or an svg group reads as its
    // labels; an HTML data-part box reads as laid out, so its block children
    // do not run together. Identity still uses the plain text content.
    function partText(el) {
        if (el.namespaceURI === SVG_NS && el.localName !== "text") {
            const labels = [];
            for (const t of el.querySelectorAll("text")) {
                const s = textInfo(t).text;
                if (s) labels.push(s);
            }
            if (labels.length) return labels.join(" \u00b7 ");
        } else if (el.namespaceURI === HTML_NS && (el.hasAttribute("data-part") || BLOCK_TAGS[el.localName]) && typeof el.innerText === "string") {
            const s = normalizeText(el.innerText);
            if (s) return s;
        }
        const s = textInfo(el).text;
        return s || ariaLabel(el) || labelledText(el);
    }

    function capturePart(el) {
        if (!isPart(el)) return null;
        const anchor = shrinkAnchor({ kind: "part", target: captureTarget(el) });
        if (!anchor) return null;
        return { anchor, quote: quoteOf(partText(el)) };
    }

    // The first and last text inside the range that belongs to a part and
    // shows something. Element boundaries (a whole section, a triple click)
    // map inward to that text.
    function rangeEnds(range) {
        let first = null;
        let last = null;
        const root = range.commonAncestorContainer;
        const nodes = root.nodeType === 3 ? [root] : textNodesUnder(root);
        for (const n of nodes) {
            if (!range.intersectsNode(n) || !partOf(n)) continue;
            const s0 = n === range.startContainer ? range.startOffset : 0;
            const e0 = n === range.endContainer ? range.endOffset : n.data.length;
            if (e0 <= s0 || !/\S/.test(n.data.slice(s0, e0))) continue;
            if (!first) first = [n, s0];
            last = [n, e0];
        }
        return first && last ? { start: first, end: last } : null;
    }

    function captureRange(range) {
        if (!range || range.collapsed) return null;
        if (inEditable(range.startContainer) || inEditable(range.endContainer)) return null;
        if (inControl(range.startContainer) || inControl(range.endContainer)) return null;
        const ends = rangeEnds(range);
        if (!ends) return null;
        const [sn, so0] = ends.start;
        let [en, eo0] = ends.end;
        if (inEditable(sn) || inEditable(en) || inControl(sn) || inControl(en)) return null;
        const startEl = partOf(sn);
        let endEl = partOf(en);
        // Svg labels sit apart on the drawing, so a selection from one label
        // to another part is clipped to the end of the first.
        if (startEl !== endEl && (startEl.namespaceURI === SVG_NS || endEl.namespaceURI === SVG_NS)) {
            const p = domPoint(startEl, textInfo(startEl).text.length, true);
            if (p.node.nodeType !== 3) return null;
            endEl = startEl;
            en = p.node;
            eo0 = p.offset;
        }
        const so = normOffset(startEl, sn, so0);
        const eo = normOffset(endEl, en, eo0);
        const r = range.cloneRange();
        r.setStart(sn, so0);
        r.setEnd(en, eo0);
        const text = rangeText(r);
        if (!text) return null;
        const startText = textInfo(startEl).text;
        const endText = textInfo(endEl).text;
        const anchor = shrinkAnchor({
            kind: "text",
            start: { target: captureTarget(startEl), offset: so },
            end: { target: captureTarget(endEl), offset: eo },
            prefix: startText.slice(Math.max(0, so - AFFIX), so),
            suffix: endText.slice(eo, eo + AFFIX),
            // The quote shows at most 1,000 characters; this hash covers all
            // of the selected text, so a change in the middle is seen.
            qhash: hashOf(text),
        });
        if (!anchor) return null;
        return { anchor, quote: quoteOf(text) };
    }

    // ---- DOM: resolution -------------------------------------------------------

    // A part found by its key (id, data-part name or unique label). Same
    // text and table evidence: exact, unless it is no longer a part (it grew
    // into a container), which is approximate. Other text: approximate. Table
    // evidence that differs with the same text means the key moved to another
    // row: no match.
    function keyedResult(el, t) {
        if (el.localName !== t.tag) return t.table ? null : { status: "approximate", reason: "text-changed", el };
        if (textInfo(el).hash === t.hash) {
            if (!tableEvidenceEqual(t.table, tableOf(el))) return null;
            return isPart(el) ? { status: "exact", el } : { status: "approximate", reason: "text-changed", el };
        }
        // A changed table part must still be in the same table and column.
        if (t.table) {
            const live = tableOf(el);
            if (!live || live.key !== t.table.key || (live.col === undefined ? t.table.col !== undefined : live.col !== t.table.col)) return null;
        }
        return { status: "approximate", reason: "text-changed", el };
    }

    // The surviving scope, never a part at the old path: that may be another
    // row or paragraph.
    function scopeResult(doc, t) {
        const sc = scopeElement(doc, t.scope);
        return sc ? { status: "approximate", reason: "moved", el: sc } : { status: "lost", reason: "lost" };
    }

    function resolveTarget(doc, t) {
        if (!t || typeof t !== "object" || typeof t.tag !== "string") return { status: "lost", reason: "lost" };
        const idx = index(doc);
        // An explicit key decides alone. If it is missing or on two elements,
        // the thread goes to its scope or is lost: never to an anonymous match.
        const hasId = typeof t.id === "string" && !!t.id;
        const hasPart = !!t.part && typeof t.part === "object";
        if (hasId || hasPart) {
            const byId = hasId ? (idx.ids.get(t.id) || []) : [];
            if (byId.length === 1) {
                const r = keyedResult(byId[0], t);
                if (r) return r;
            } else if (hasPart && byId.length === 0) {
                const named = idx.dataParts.filter((el) => samePart(t.part, partKey(el)));
                if (named.length === 1) {
                    const r = keyedResult(named[0], t);
                    if (r) return r;
                }
            }
            return scopeResult(doc, t);
        }
        // An anonymous part: only candidates in its captured scope.
        const live = candidates(doc, t.tag, t.hash, t.table, null, t.text, { bound: true, scope: t.scope || null });
        const chain = live.length > 1 ? chains(live) : [0];
        const near = live.map((el, i) => ({ prev: neighborHash(el, -1), next: neighborHash(el, 1), chain: chain[i] }));
        let evidence = false;
        const at0 = t.same && typeof t.same.index === "number" ? live[t.same.index] : undefined;
        if (at0) {
            const sc = scopeOf(at0);
            const n0 = near[t.same.index];
            // Structural evidence for a unique part: its row, its scope id,
            // the same path when it has no neighbour then or now
            // (an only child), or a label that is still unique in the same
            // scope. Role and classes are recorded for the agent; they never
            // vouch for a part, since utility classes repeat across the page.
            evidence = !!t.table || (!!t.scope && !!t.scope.id)
                || (!!t.scope && !t.scope.id && !!sc && sc.path === t.scope.path && !t.same.prev && !t.same.next && !n0.prev && !n0.next)
                || (typeof t.label === "string" && !!t.label && ariaLabel(at0) === t.label
                    && labelled(doc, t.label, sc && sc.id ? scopeElement(doc, sc) : null).length === 1);
        }
        const at = sameIndexMatch(t.same, near, evidence);
        // A match that is no longer a part (it grew into a container) goes to
        // the scope: a new inner leaf never takes the thread.
        if (at >= 0 && isPart(live[at])) return { status: "exact", el: live[at] };
        return scopeResult(doc, t);
    }

    function resolveFull(doc, anchor, quote) {
        if (anchor.kind === "canvas") return { status: "exact", canvas: true };
        if (anchor.kind === "part") {
            const r = resolveTarget(doc, anchor.target);
            if (r.status === "exact" && r.el.namespaceURI === HTML_NS) {
                const range = doc.createRange();
                range.selectNodeContents(r.el);
                r.range = range;
            }
            return r;
        }
        if (anchor.kind !== "text" || !anchor.start || !anchor.end) return { status: "lost", reason: "lost" };
        const rs = resolveTarget(doc, anchor.start.target);
        const re = resolveTarget(doc, anchor.end.target);
        let range = null;
        let matches = false;
        const so = anchor.start.offset;
        const eo = anchor.end.offset;
        const okOffset = (el, o) => Number.isInteger(o) && o >= 0 && o <= textInfo(el).text.length;
        if (rs.status === "exact" && re.status === "exact" && okOffset(rs.el, so) && okOffset(re.el, eo)
            && (rs.el !== re.el || so < eo) && !(rs.el.compareDocumentPosition(re.el) & 2)) {
            range = rangeBetween(doc, rs.el, so, re.el, eo);
            if (range) {
                const st = textInfo(rs.el).text;
                const et = textInfo(re.el).text;
                // A shrunk anchor keeps a shorter context, so compare the ends.
                const live = rangeText(range);
                matches = typeof anchor.qhash === "string" && anchor.qhash === hashOf(live)
                    && typeof quote === "string" && quoteOf(live) === quote
                    && st.slice(Math.max(0, so - AFFIX), so).endsWith(String(anchor.prefix || ""))
                    && et.slice(eo, eo + AFFIX).startsWith(String(anchor.suffix || ""));
            }
        }
        const whole = textAnchorResult(rs, re, matches);
        if (whole.status === "exact") return { status: "exact", el: rs.el, range, text: true };
        return whole;
    }

    function tableRowsByEvidence(doc, table) {
        const out = [];
        for (const t of doc.querySelectorAll("table")) {
            if (headerOf(t).key !== table.key) continue;
            for (const row of t.rows) {
                if (cellsEqual(table.cells, Array.prototype.map.call(row.cells, (x) => textInfo(x).text))) out.push(row);
            }
        }
        return out;
    }

    // An agent override names a part by id, svg part or table evidence, with
    // an optional quote that must occur once in the part.
    function resolveShort(doc, anchor) {
        if (anchor.kind === "canvas") return { status: "exact", canvas: true };
        const t = anchor.target;
        if (!t || typeof t.tag !== "string") return { status: "lost", reason: "lost" };
        const isTable = t.tag === "tr" || t.tag === "td" || t.tag === "th";
        const tb = t.table;
        if (isTable && (!tb || typeof tb.key !== "string" || !Array.isArray(tb.cells) || (t.tag !== "tr" && !finite(tb.col)))) {
            return { status: "lost", reason: "lost" };
        }
        let el = null;
        if (typeof t.id === "string" && t.id) {
            const found = index(doc).ids.get(t.id) || [];
            if (found.length === 1 && found[0].localName === t.tag) el = found[0];
        } else if (t.part && typeof t.part === "object") {
            const found = index(doc).dataParts.filter((c) => samePart(t.part, partKey(c)));
            if (found.length === 1 && found[0].localName === t.tag) el = found[0];
        } else if (isTable) {
            const rows = tableRowsByEvidence(doc, tb);
            if (rows.length === 1) el = t.tag === "tr" ? rows[0] : rows[0].cells[tb.col] || null;
            if (el && el.localName !== t.tag) el = null;
        }
        if (!el) return { status: "lost", reason: "lost" };
        if (isTable) {
            const live = tableOf(el);
            if (!live || live.key !== tb.key || !cellsEqual(tb.cells, live.cells)) return { status: "lost", reason: "lost" };
            if (t.tag !== "tr" && live.col !== tb.col) return { status: "lost", reason: "lost" };
        }
        if (anchor.kind === "part" || typeof anchor.quote !== "string" || !anchor.quote) {
            const r = { status: "exact", el };
            if (el.namespaceURI === HTML_NS) { r.range = doc.createRange(); r.range.selectNodeContents(el); }
            return r;
        }
        const text = textInfo(el).text;
        const q = normalizeText(anchor.quote);
        const first = q ? text.indexOf(q) : -1;
        if (first < 0 || text.indexOf(q, first + 1) >= 0) return { status: "lost", reason: "lost" };
        const range = rangeBetween(doc, el, first, el, first + q.length);
        return range ? { status: "exact", el, range, text: true } : { status: "lost", reason: "lost" };
    }

    function resolveAny(doc, anchor, quote) {
        if (!anchor || typeof anchor !== "object") return { status: "lost", reason: "lost" };
        const full = anchor.kind === "canvas"
            || (anchor.kind === "part" && anchor.target && typeof anchor.target.hash === "string")
            || (anchor.kind === "text" && anchor.start && anchor.end);
        return full ? resolveFull(doc, anchor, quote) : resolveShort(doc, anchor);
    }

    function resolveThread(doc, thread, ctx) {
        try {
            if (overrideUsable(thread.override, ctx)) {
                const o = resolveAny(doc, thread.override.anchor, thread.override.anchor.quote);
                if (o.status === "exact") { o.override = true; return o; }
            }
            if (finite(ctx && ctx.clearedRev) && thread.rev < ctx.clearedRev) return { status: "lost", reason: "cleared" };
            return resolveAny(doc, thread.anchor, thread.quote);
        } catch (err) {
            return { status: "lost", reason: "lost" };
        }
    }

    // ---- Geometry ---------------------------------------------------------------

    function round(n) {
        return Math.round(n * 10) / 10;
    }

    function clipRect(r, win) {
        if (!r) return null;
        const vw = win.innerWidth;
        const vh = win.innerHeight;
        const x1 = Math.max(0, r.left);
        const y1 = Math.max(0, r.top);
        const x2 = Math.min(vw, r.right);
        const y2 = Math.min(vh, r.bottom);
        if (!(x2 >= x1 && y2 >= y1) || ![x1, y1, x2, y2].every(isFinite)) return null;
        if (x2 === x1 && y2 === y1 && r.width + r.height > 0) return null;
        return { x: round(x1), y: round(y1), width: round(x2 - x1), height: round(y2 - y1) };
    }

    // Some engines give no client rects for a range in svg text: then the
    // bounding box, or the box of the part around the range end.
    function rangeRects(range) {
        const rects = range.getClientRects();
        if (rects.length) return rects;
        const r = range.getBoundingClientRect();
        if (r.width || r.height) return [r];
        const el = partOf(range.endContainer);
        return el ? [el.getBoundingClientRect()] : [];
    }

    function resultRect(res) {
        if (res.range) {
            const r = res.range.getBoundingClientRect();
            if (r.width || r.height) return r;
        }
        return res.el ? res.el.getBoundingClientRect() : null;
    }

    // ---- The running script -----------------------------------------------------

    function start(win, options) {
        const doc = win.document;
        const opts = options || {};
        let state = null;
        let active = false;
        let host = null;
        let root = null;
        let overlay = null;
        let paint = null;
        let styleEl = null;
        let repairs = 0;
        let lastRepair = 0;
        let repairTimer = 0;
        let mo = null;
        let ro = null;
        let resolveTimer = 0;
        let lastResolve = 0;
        let layoutFrame = 0;
        let layouts = 0;
        let selectionTimer = 0;
        let postTimer = 0;
        let pointerDown = false;
        let pointerType = "mouse";
        let downAt = null;
        let hoverEl = null;
        let hoverHold = 0;
        let hideTimer = 0;
        let hoverNext = null;
        let selTarget = null;
        let picker = null;
        let results = new Map();
        let stateSeq = 0;
        let resultsSeq = -1;
        const nodeKeys = new WeakMap();
        let nodeKeyNext = 0;
        let lastPosted = "";
        const sent = [];
        const listeners = [];

        function post(msg, essential) {
            const now = Date.now();
            while (sent.length && now - sent[0] > 1000) sent.shift();
            if (sent.length >= POST_LIMIT) return false;
            if (!essential && sent.length >= POST_LIMIT - 4) return false;
            sent.push(now);
            try { win.parent.postMessage(msg, "*"); } catch (err) { return false; }
            return true;
        }

        function postTarget(cap, rect) {
            if (!cap || !state || !state.canWrite) return;
            const r = clipRect(rect, win) || { x: 0, y: 0, width: 0, height: 0 };
            post({ type: "canvas-comment-target", gen: state.gen, anchor: cap.anchor, quote: cap.quote, rect: r }, true);
        }

        // -- DOM footprint --

        const CSS_TEXT = ":host{all:initial}"
            + ".ov{position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden}"
            + ".b{position:fixed;pointer-events:auto;display:inline-flex;align-items:center;justify-content:center;gap:3px;height:28px;min-width:28px;padding:0 6px;box-sizing:border-box;border-radius:14px;border:1px solid #d9d3c7;background:#fff;color:#6f6a62;font:600 12px/1 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.12);cursor:pointer;margin:0;touch-action:manipulation;-webkit-user-select:none;user-select:none}"
            + ".b:hover{border-color:#b9b2a5;color:#3d3a35}"
            + ".b.cnt{border-color:#e8c79f;background:#f8ead9;color:#8a4612}"
            + ".b svg{width:14px;height:14px;flex:none}"
            + ".ring{position:fixed;border:2px solid #1f6feb;border-radius:4px;box-shadow:0 0 0 2px rgba(31,111,235,.25);pointer-events:none}"
            + ".tint{position:fixed;background:rgba(232,199,159,.45);pointer-events:none;border-radius:2px}"
            + ".part{position:fixed;outline:2px solid rgba(232,199,159,.9);background:rgba(232,199,159,.25);pointer-events:none;border-radius:2px}";
        const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v6"/><path d="M9 10h6"/></g></svg>';
        const ICON_PLAIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';

        function makeHost() {
            host = doc.createElement(HOST_TAG);
            host.setAttribute("style", "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:block");
            root = host.attachShadow({ mode: "closed" });
            const st = doc.createElement("style");
            st.textContent = CSS_TEXT;
            overlay = doc.createElement("div");
            overlay.className = "ov";
            paint = doc.createElement("div");
            overlay.appendChild(paint);
            root.appendChild(st);
            root.appendChild(overlay);
            styleEl = doc.createElement("style");
            styleEl.setAttribute("data-ps-comments", "");
            styleEl.textContent = "::highlight(" + HIGHLIGHT + "){background-color:rgba(232,199,159,.55)}";
        }

        function attachHost() {
            if (!host) makeHost();
            if (host.parentNode !== doc.documentElement) doc.documentElement.appendChild(host);
            if (!styleEl.isConnected) (doc.head || doc.documentElement).appendChild(styleEl);
        }

        function detachHost() {
            if (host && host.parentNode) host.parentNode.removeChild(host);
            if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
            clearHighlights();
        }

        function ours(node) {
            return !!node && (node === host || node === styleEl || (styleEl && styleEl.contains(node)));
        }

        function repair() {
            if (!active || repairTimer) return;
            if (repairs >= REPAIR_MAX) return;
            const wait = Math.max(0, lastRepair + REPAIR_MS - Date.now());
            repairTimer = win.setTimeout(() => {
                repairTimer = 0;
                if (!active) return;
                if (host.parentNode === doc.documentElement && styleEl.isConnected) return;
                if (repairs >= REPAIR_MAX) return;
                repairs++;
                lastRepair = Date.now();
                attachHost();
                scheduleLayout();
            }, wait);
        }

        // -- Highlights --

        const canHighlight = !!(win.CSS && win.CSS.highlights && typeof win.Highlight === "function");
        let highlighted = null;

        function clearHighlights() {
            highlighted = null;
            if (canHighlight) { try { win.CSS.highlights.delete(HIGHLIGHT); } catch (err) { /* ignore */ } }
        }

        // The ranges of open exact threads whose part is rendered visible,
        // set at layout time. An unchanged list is not set again.
        function applyHighlights(ranges) {
            if (!canHighlight || !active) return;
            if (highlighted && highlighted.length === ranges.length && highlighted.every((r, i) => r === ranges[i])) return;
            highlighted = ranges;
            try {
                if (ranges.length) win.CSS.highlights.set(HIGHLIGHT, new win.Highlight(...ranges));
                else win.CSS.highlights.delete(HIGHLIGHT);
            } catch (err) { /* ignore */ }
        }

        // -- Resolution --

        function resolveAll() {
            resolveTimer = 0;
            lastResolve = Date.now();
            if (!state) return;
            // While the mode is on, the observer marks page changes. Without
            // it, read the page again.
            if (!active) invalidate();
            const ctx = { clearedRev: state.clearedRev, docRev: state.docRev };
            const next = new Map();
            for (const t of state.threads) next.set(t.tid, resolveThread(doc, t, ctx));
            results = next;
            resultsSeq = stateSeq;
            scheduleLayout();
            schedulePost();
        }

        function scheduleResolve(now) {
            if (resolveTimer) return;
            const wait = now ? 0 : Math.max(0, lastResolve + RESOLVE_MS - Date.now());
            resolveTimer = win.setTimeout(resolveAll, wait);
        }

        function resolvedPayload() {
            const out = [];
            for (const t of state.threads) {
                const r = results.get(t.tid) || { status: "lost", reason: "lost" };
                const item = { tid: t.tid, status: r.status, rect: r.canvas ? null : clipRect(resultRect(r), win) };
                if (r.reason) item.reason = r.reason;
                out.push(item);
            }
            return out;
        }

        function schedulePost() {
            if (postTimer || !state) return;
            postTimer = win.setTimeout(() => {
                postTimer = 0;
                // Only results computed for the current state are posted.
                if (!state || resultsSeq !== stateSeq) return;
                const payload = resolvedPayload();
                const key = JSON.stringify(payload);
                if (key === lastPosted) return;
                if (post({ type: "canvas-comment-resolved", gen: state.gen, results: payload }, false)) lastPosted = key;
                else schedulePost();
            }, 100);
        }

        // -- Buttons and markers --

        // Buttons live across layouts, keyed by what they point at, so a
        // relayout between pointer down and click never loses the click.
        // They take no tab stop: the page's tab order stays as it was.
        const buttons = new Map();
        function button(key, kind, label, count, act, target) {
            let b = buttons.get(key);
            if (!b) {
                b = doc.createElement("button");
                b.type = "button";
                b.tabIndex = -1;
                const stop = (e) => { e.stopPropagation(); };
                const hold = (e) => { e.preventDefault(); e.stopPropagation(); };
                // A touch acts on lift: some engines send no click for a tap
                // on a shadow button. The click that may follow is ignored,
                // unless the button points at another part by then.
                let actedAt = 0;
                let actedFor = null;
                let touchAt = null;
                const act = () => {
                    if (Date.now() - actedAt < 600 && actedFor === b.psFor) return;
                    actedAt = Date.now();
                    actedFor = b.psFor;
                    if (b.psAct) b.psAct();
                };
                const lifted = (x, y) => touchAt && Math.hypot(x - touchAt.x, y - touchAt.y) < 10;
                b.addEventListener("pointerdown", (e) => {
                    hold(e);
                    touchAt = e.pointerType && e.pointerType !== "mouse" ? { x: e.clientX, y: e.clientY } : null;
                });
                b.addEventListener("mousedown", hold);
                b.addEventListener("touchstart", (e) => {
                    stop(e);
                    const t = e.changedTouches && e.changedTouches[0];
                    if (t) touchAt = { x: t.clientX, y: t.clientY };
                }, { passive: true });
                b.addEventListener("pointerup", (e) => {
                    stop(e);
                    if (e.pointerType && e.pointerType !== "mouse" && lifted(e.clientX, e.clientY)) { touchAt = null; act(); }
                });
                b.addEventListener("touchend", (e) => {
                    stop(e);
                    const t = e.changedTouches && e.changedTouches[0];
                    if (t && lifted(t.clientX, t.clientY)) { touchAt = null; act(); }
                });
                b.addEventListener("pointercancel", () => { touchAt = null; });
                b.addEventListener("mouseup", stop);
                b.addEventListener("click", (e) => { hold(e); act(); });
                buttons.set(key, b);
            }
            const face = kind + "|" + label + "|" + (count || 0);
            if (b.psFace !== face) {
                b.psFace = face;
                b.className = count ? "b cnt" : "b";
                b.setAttribute("aria-label", label);
                b.title = label;
                b.dataset.kind = kind;
                b.innerHTML = count ? ICON_PLAIN : ICON;
                if (count) b.appendChild(doc.createTextNode(String(count)));
            }
            b.psAct = act;
            b.psFor = target || null;
            b.psUsed = true;
            return b;
        }

        function inViewport(r) {
            return r && r.bottom > 0 && r.right > 0 && r.top < win.innerHeight && r.left < win.innerWidth && (r.width > 0 || r.height > 0);
        }

        // Outside the right edge, or inside it near the frame edge.
        function spotOutside(r) {
            const vw = win.innerWidth;
            let x = r.right + GAP;
            let dir = 1;
            if (x + BTN > vw - 2) { x = r.right - BTN - 2; dir = -1; }
            const y = r.top + Math.max(0, (Math.min(r.height, 40) - BTN) / 2);
            return { x, y, dir };
        }

        function spotInside(r) {
            return { x: r.right - BTN - 3, y: r.top + (r.height - BTN) / 2, dir: -1 };
        }

        function spotFor(el, kind) {
            const r = el.getBoundingClientRect();
            if (!inViewport(r)) return null;
            return kind === "cell" ? spotInside(r) : spotOutside(r);
        }

        // The other side of the part: outside its left edge, or inside it.
        function spotOther(el, kind) {
            const r = el.getBoundingClientRect();
            if (!inViewport(r)) return null;
            if (kind === "cell") return { x: r.left + 3, y: r.top + (r.height - BTN) / 2, dir: 1 };
            let x = r.left - BTN - GAP;
            let dir = -1;
            if (x < 2) { x = r.left + 2; dir = 1; }
            return { x, y: r.top + Math.max(0, (Math.min(r.height, 40) - BTN) / 2), dir };
        }

        // Whether a button at this spot would cover a page control: its
        // whole square against every control inside the part, and the
        // topmost page element at its centre and corners for a control
        // that lies over the part from elsewhere on the page.
        function coversControl(s, part) {
            const hit = (c) => {
                for (const q of c.getClientRects()) {
                    if ((q.width > 0 || q.height > 0) && q.left < s.x + BTN && q.right > s.x && q.top < s.y + BTN && q.bottom > s.y) return true;
                }
                return false;
            };
            for (const c of controlsUnder(part)) if (hit(c)) return true;
            if (typeof doc.elementsFromPoint !== "function") return false;
            const pts = [[BTN / 2, BTN / 2], [3, 3], [BTN - 3, 3], [3, BTN - 3], [BTN - 3, BTN - 3]];
            for (const [dx, dy] of pts) {
                let els = [];
                try { els = doc.elementsFromPoint(s.x + dx, s.y + dy); } catch (err) { return false; }
                const top = els.find((n) => !ours(n));
                if (top && inControl(top)) return true;
            }
            return false;
        }

        function kindOf(el) {
            if (el.localName === "tr") return "row";
            if ((el.localName === "td" || el.localName === "th") && rowOf(el)) return "cell";
            return "part";
        }

        function labelFor(kind) {
            if (kind === "row") return "Comment on this row";
            if (kind === "cell") return "Comment on this cell";
            if (kind === "sel") return "Comment on the selection";
            return "Comment on this part";
        }

        function clampSpot(s) {
            const vw = win.innerWidth;
            const vh = win.innerHeight;
            s.x = Math.min(Math.max(2, s.x), Math.max(2, vw - BTN - 2));
            s.y = Math.min(Math.max(2, s.y), Math.max(2, vh - BTN - 2));
            return s;
        }

        function overlaps(a, b) {
            return Math.abs(a.x - b.x) < BTN + 2 && Math.abs(a.y - b.y) < BTN;
        }

        // Markers of parts that are rendered visible now. A hidden twin keeps
        // its thread but shows no marker.
        function markerGroups(vis) {
            const groups = new Map();
            for (const t of state.threads) {
                if (!t.open) continue;
                const r = results.get(t.tid);
                if (!r || r.canvas || r.status === "lost" || !r.el || !vis(r.el)) continue;
                let key;
                let spot;
                if (r.status === "exact" && r.range && r.text) {
                    const rects = rangeRects(r.range);
                    const last = rects[rects.length - 1];
                    if (!last || !inViewport(last)) continue;
                    // Threads share a marker only when their ranges end at the
                    // same text position, not merely at the same pixel.
                    const endNode = r.range.endContainer;
                    if (!nodeKeys.has(endNode)) nodeKeys.set(endNode, ++nodeKeyNext);
                    key = "t:" + nodeKeys.get(endNode) + ":" + r.range.endOffset;
                    spot = { x: last.right + 2, y: last.top + (last.height - BTN) / 2, dir: 1 };
                } else {
                    const kind = kindOf(r.el);
                    spot = spotFor(r.el, kind);
                    if (!spot) continue;
                    key = r.el;
                }
                let g = groups.get(key);
                if (!g) { g = { spot, tids: [], comments: 0, el: r.el }; groups.set(key, g); }
                g.tids.push(t.tid);
                g.comments += t.count;
            }
            return Array.from(groups.values());
        }

        function layout() {
            layoutFrame = 0;
            if (!active || !overlay) return;
            layouts++;
            paint.textContent = "";
            for (const b of buttons.values()) b.psUsed = false;
            const placed = [];
            const settle = (s) => {
                clampSpot(s);
                let guard = 0;
                while (placed.some((p) => overlaps(p, s)) && guard++ < 8) { s.x += (s.dir || -1) * (BTN + 4); clampSpot(s); }
                return s;
            };
            const put = (b, s) => {
                placed.push(s);
                b.style.left = s.x + "px";
                b.style.top = s.y + "px";
                if (b.parentNode !== overlay) overlay.appendChild(b);
            };
            const place = (b, s) => put(b, settle(s));
            const seen = new Map();
            const vis = (el) => {
                let v = seen.get(el);
                if (v === undefined) { v = renderedVisible(el); seen.set(el, v); }
                return v;
            };
            const ranges = [];
            for (const t of state.threads) {
                const r = results.get(t.tid);
                if (t.open && r && r.status === "exact" && r.range && r.el && vis(r.el)) ranges.push(r.range);
            }
            if (canHighlight) applyHighlights(ranges);
            else {
                for (const range of ranges) {
                    for (const q of range.getClientRects()) {
                        if (!inViewport(q)) continue;
                        const d = doc.createElement("div");
                        d.className = "tint";
                        d.style.cssText = "left:" + q.left + "px;top:" + q.top + "px;width:" + q.width + "px;height:" + q.height + "px";
                        paint.appendChild(d);
                    }
                }
            }
            for (const t of state.threads) {
                const r = results.get(t.tid);
                if (!t.open || !r || r.status !== "exact" || r.range || !r.el || !vis(r.el)) continue;
                const q = r.el.getBoundingClientRect();
                if (!inViewport(q)) continue;
                const d = doc.createElement("div");
                d.className = "part";
                d.style.cssText = "left:" + q.left + "px;top:" + q.top + "px;width:" + q.width + "px;height:" + q.height + "px";
                paint.appendChild(d);
            }
            for (const g of markerGroups(vis).slice(0, MARKER_MAX)) {
                const label = g.tids.length === 1 ? "1 comment thread" : g.tids.length + " comment threads";
                const tid = g.tids[0];
                const b = button("m:" + g.tids.join(" "), "marker", label, g.tids.length,
                    () => post({ type: "canvas-comment-open", gen: state.gen, tid }, true));
                b.dataset.tids = g.tids.join(" ");
                place(b, g.spot);
            }
            if (state.canWrite && selTarget) {
                const rects = rangeRects(selTarget.range);
                const end = rects[rects.length - 1];
                if (end && inViewport(end)) {
                    const touch = pointerType === "touch";
                    let y = touch ? end.bottom + GAP + 16 : end.top - BTN - GAP;
                    if (!touch && y < 2) y = end.bottom + GAP;
                    if (touch && y + BTN > win.innerHeight - 2) y = end.top - BTN - GAP;
                    const range = selTarget.range;
                    const b = button("sel", "sel", labelFor("sel"), 0,
                        () => {
                            // Capture again: the page may have changed the
                            // text since the button appeared.
                            freshen();
                            const cap = captureRange(range);
                            if (cap) postTarget(cap, range.getBoundingClientRect());
                            selTarget = null;
                            scheduleLayout();
                        });
                    place(b, { x: end.right - BTN / 2, y, dir: -1 });
                }
            }
            if (state.canWrite && hoverEl && !selTarget && !picker && hoverEl.isConnected) {
                const items = [];
                const kind = kindOf(hoverEl);
                if (kind === "cell") items.push([rowOf(hoverEl), "row"], [hoverEl, "cell"]);
                else items.push([hoverEl, kind]);
                for (const [el, k] of items) {
                    const b = button("h:" + k, k, labelFor(k), 0, () => {
                        freshen();
                        // The page may have hidden or changed the part since
                        // the button appeared.
                        if (!eligible(el)) { hoverEl = null; scheduleLayout(); return; }
                        const cap = capturePart(el);
                        if (cap) postTarget(cap, el.getBoundingClientRect());
                    }, el);
                    // Never over a page control: try the other side, else no
                    // hover button (the picker still offers the part).
                    let shown = false;
                    for (const s0 of [spotFor(el, k), spotOther(el, k)]) {
                        if (!s0) continue;
                        const s = settle(s0);
                        if (coversControl(s, el)) continue;
                        put(b, s);
                        shown = true;
                        break;
                    }
                    if (!shown) b.psUsed = false;
                }
            }
            if (picker) {
                const el = picker.list[picker.i];
                if (el) {
                    const q = el.getBoundingClientRect();
                    const d = doc.createElement("div");
                    d.className = "ring";
                    d.dataset.kind = "ring";
                    d.style.cssText = "left:" + (q.left - 3) + "px;top:" + (q.top - 3) + "px;width:" + (q.width + 2) + "px;height:" + (q.height + 2) + "px";
                    paint.appendChild(d);
                }
            }
            for (const [key, b] of buttons) {
                if (!b.psUsed) { if (b.parentNode) b.parentNode.removeChild(b); buttons.delete(key); }
            }
            schedulePost();
        }

        function scheduleLayout() {
            if (layoutFrame || !active) return;
            layoutFrame = win.requestAnimationFrame(layout);
        }

        // -- Hover, touch, selection --

        function setHover(el, hold) {
            win.clearTimeout(hideTimer);
            hideTimer = 0;
            hoverNext = null;
            if (el !== hoverEl) { hoverEl = el; scheduleLayout(); }
            if (hold) hoverHold = Date.now() + hold;
        }

        function hideHoverSoon(ms) {
            if ((hideTimer && !hoverNext) || !hoverEl) return;
            win.clearTimeout(hideTimer);
            hoverNext = null;
            hideTimer = win.setTimeout(() => {
                hideTimer = 0;
                if (Date.now() < hoverHold) return;
                hoverEl = null;
                scheduleLayout();
            }, ms);
        }

        // Between nested parts (a label and its diagram) the hover moves after
        // a moment, so the pointer can cross one part on its way to the
        // other part's button.
        function moveHoverSoon(el, ms) {
            if (hideTimer && hoverNext === el) return;
            win.clearTimeout(hideTimer);
            hoverNext = el;
            hideTimer = win.setTimeout(() => {
                hideTimer = 0;
                hoverNext = null;
                if (Date.now() < hoverHold || !el.isConnected) return;
                hoverEl = el;
                scheduleLayout();
            }, ms);
        }

        function clearHover() {
            win.clearTimeout(hideTimer);
            hideTimer = 0;
            hoverNext = null;
            hoverHold = 0;
            if (hoverEl) { hoverEl = null; scheduleLayout(); }
        }

        function onMouseMove(e) {
            if (!state || !state.canWrite || pointerDown) return;
            if (e.target === host) { win.clearTimeout(hideTimer); hideTimer = 0; hoverNext = null; return; }
            // Over a control the button goes at once: it must not take the
            // control's click.
            if (inControl(e.target)) { clearHover(); return; }
            const el = pointerPart(e.target, e.clientX, e.clientY);
            if (el) {
                // One hover button. It holds its part while the pointer
                // crosses other parts on the way to it.
                if (hoverEl && el !== hoverEl && hoverEl.isConnected) moveHoverSoon(el, 300);
                else setHover(el, 0);
            } else hideHoverSoon(300);
        }

        function onMouseOut(e) {
            if (!e.relatedTarget) hideHoverSoon(200);
        }

        function onPointerDown(e) {
            if (e.target === host) return;
            pointerDown = true;
            pointerType = e.pointerType || "mouse";
            downAt = { x: e.clientX, y: e.clientY, t: Date.now() };
            if (picker) closePicker();
        }

        function onPointerUp(e) {
            if (e.target === host) return;
            pointerDown = false;
            pointerType = e.pointerType || pointerType;
            if (pointerType === "touch" && downAt && state && state.canWrite
                && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) < 10 && Date.now() - downAt.t < 600) {
                const el = pointerPart(e.target, e.clientX, e.clientY);
                if (el) setHover(el, 5000);
            }
            downAt = null;
            scheduleSelection();
        }

        function currentSelectionTarget() {
            const sel = win.getSelection ? win.getSelection() : null;
            if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
            if (inEditable(sel.anchorNode) || inEditable(sel.focusNode)) return null;
            // Several ranges (Firefox table or Ctrl selections) cannot be one
            // anchor without taking in text that was not selected.
            if (sel.rangeCount !== 1) return null;
            freshen();
            const range = sel.getRangeAt(0).cloneRange();
            const cap = captureRange(range);
            return cap ? { cap, range } : null;
        }

        function checkSelection() {
            selectionTimer = 0;
            if (!state || !state.canWrite) return;
            if (pointerDown) { scheduleSelection(); return; }
            selTarget = currentSelectionTarget();
            if (selTarget) hoverEl = null;
            scheduleLayout();
        }

        function scheduleSelection() {
            win.clearTimeout(selectionTimer);
            selectionTimer = win.setTimeout(checkSelection, SELECTION_MS);
        }

        function onSelectionChange() {
            if (selTarget) { selTarget = null; scheduleLayout(); }
            scheduleSelection();
        }

        // -- Keyboard --

        function isMac() {
            const p = (win.navigator && (win.navigator.userAgentData && win.navigator.userAgentData.platform || win.navigator.platform)) || "";
            return /mac|iphone|ipad/i.test(p);
        }

        function isShortcut(e) {
            if (!(e.code === "KeyM" || String(e.key).toLowerCase() === "m") || e.shiftKey || !e.altKey) return false;
            return isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
        }

        function eat(e) {
            e.preventDefault();
            e.stopImmediatePropagation();
        }

        // While the mode is on, the observer keeps the index current, so the
        // picker and the selection reuse it.
        function openPicker() {
            // The picker list is capped; the index behind resolution is not.
            // Rendered visibility only decides what the picker offers.
            const list = [];
            for (const el of allParts(doc)) {
                if (list.length >= PICKER_MAX) break;
                if (!pickable(el) || inEditable(el)) continue;
                const r = el.getBoundingClientRect();
                if (!(r.width > 0 && r.height > 0)) continue;
                const cs = win.getComputedStyle ? win.getComputedStyle(el) : null;
                if (cs && cs.visibility !== "visible") continue;
                list.push(el);
            }
            if (!list.length) return;
            let i = list.findIndex((el) => el.getBoundingClientRect().bottom > 0);
            if (i < 0) i = 0;
            picker = { list, i };
            hoverEl = null;
            scheduleLayout();
        }

        function closePicker() {
            picker = null;
            scheduleLayout();
        }

        function movePicker(d) {
            picker.i = Math.max(0, Math.min(picker.list.length - 1, picker.i + d));
            const el = picker.list[picker.i];
            try { el.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (err) { /* ignore */ }
            scheduleLayout();
        }

        function onKeyDown(e) {
            if (!state || !state.canWrite) return;
            if (picker) {
                if (e.key === "ArrowDown" || e.key === "ArrowRight") { eat(e); movePicker(1); return; }
                if (e.key === "ArrowUp" || e.key === "ArrowLeft") { eat(e); movePicker(-1); return; }
                if (e.key === "Enter") {
                    eat(e);
                    const el = picker.list[picker.i];
                    closePicker();
                    freshen();
                    const cap = eligible(el) ? capturePart(el) : null;
                    if (cap) postTarget(cap, el.getBoundingClientRect());
                    return;
                }
                if (e.key === "Escape") { eat(e); closePicker(); return; }
                if (e.key === "Tab") closePicker();
                if (!isShortcut(e)) return;
            }
            if (!isShortcut(e)) return;
            if (inEditable(e.target)) return;
            // The shortcut itself reaches the page untouched: only the
            // picker keys, while the picker is open, are taken.
            if (picker) { closePicker(); return; }
            const s = currentSelectionTarget();
            if (s) { postTarget(s.cap, s.range.getBoundingClientRect()); return; }
            openPicker();
        }

        // -- Page changes --

        function onMutations(records) {
            let mine = true;
            let lost = false;
            let restyled = false;
            for (const r of records) {
                if (r.type === "childList") {
                    for (const n of r.removedNodes) if (n === host || n === styleEl) lost = true;
                    const nodes = Array.prototype.concat.call([], Array.from(r.addedNodes), Array.from(r.removedNodes));
                    if (ours(r.target) || (nodes.length && nodes.every(ours))) continue;
                } else if (ours(r.target)) continue;
                // A style or class change can hide or move a part without a
                // resize: lay out again. Only a class change can change
                // identity, so a style change alone keeps the index.
                if (r.type === "attributes" && (r.attributeName === "style" || r.attributeName === "class")) {
                    restyled = true;
                    if (r.attributeName === "style") continue;
                }
                mine = false;
            }
            if (lost || (!mine && (host.parentNode !== doc.documentElement || !styleEl.isConnected))) repair();
            if (restyled) scheduleLayout();
            if (mine) return;
            invalidate();
            scheduleResolve(false);
        }

        // Before a capture: apply the page changes the observer holds but has
        // not delivered yet, so the index is current and reused. Without the
        // observer, read the page again.
        function freshen() {
            if (!mo) { invalidate(); return; }
            const pending = mo.takeRecords();
            if (pending.length) onMutations(pending);
        }

        function on(target, type, fn, opt) {
            target.addEventListener(type, fn, opt);
            listeners.push([target, type, fn, opt]);
        }

        // The host is attached once per activation. Later reattachments go
        // through repair() and its budget only.
        function activate() {
            if (active) return;
            // The page may have changed while no observer watched it.
            invalidate();
            attachHost();
            active = true;
            const passive = { capture: true, passive: true };
            on(win, "mousemove", onMouseMove, passive);
            on(doc, "mouseout", onMouseOut, { passive: true });
            on(win, "pointerdown", onPointerDown, passive);
            on(win, "pointerup", onPointerUp, passive);
            on(win, "pointercancel", onPointerUp, passive);
            on(doc, "selectionchange", onSelectionChange, { passive: true });
            on(win, "keydown", onKeyDown, { capture: true });
            on(win, "scroll", scheduleLayout, passive);
            on(win, "resize", scheduleLayout, { passive: true });
            // A finished transition or animation can hide or move a part
            // with no DOM change and no resize.
            on(doc, "transitionend", scheduleLayout, passive);
            on(doc, "animationend", scheduleLayout, passive);
            mo = new win.MutationObserver(onMutations);
            mo.observe(doc, { childList: true, subtree: true, characterData: true, attributes: true,
                attributeFilter: ["id", "data-part", "class", "style", "role", "aria-label", "aria-labelledby", "aria-hidden", "hidden", "contenteditable", "inert", "href"] });
            if (typeof win.ResizeObserver === "function") {
                ro = new win.ResizeObserver(scheduleLayout);
                ro.observe(doc.documentElement);
                if (doc.body) ro.observe(doc.body);
            }
        }

        function deactivate() {
            if (!active) { detachHost(); return; }
            active = false;
            for (const [t, type, fn, opt] of listeners) t.removeEventListener(type, fn, opt);
            listeners.length = 0;
            if (mo) mo.disconnect();
            if (ro) ro.disconnect();
            mo = ro = null;
            for (const id of [resolveTimer, selectionTimer, hideTimer, repairTimer]) win.clearTimeout(id);
            resolveTimer = selectionTimer = hideTimer = repairTimer = 0;
            if (layoutFrame) win.cancelAnimationFrame(layoutFrame);
            layoutFrame = 0;
            hoverEl = null;
            hoverNext = null;
            selTarget = null;
            picker = null;
            pointerDown = false;
            for (const b of buttons.values()) if (b.parentNode) b.parentNode.removeChild(b);
            buttons.clear();
            if (paint) paint.textContent = "";
            detachHost();
        }

        function apply() {
            if (!state) return;
            const mayRun = state.on;
            if (mayRun) {
                activate();
                scheduleResolve(true);
            } else {
                deactivate();
                // One resolution so the thread list can show its notes.
                if (state.threads.length) resolveAll();
            }
        }

        function onMessage(e) {
            if (e.source !== win.parent) return;
            const d = e.data;
            if (!d || typeof d !== "object" || d.type !== "canvas-comments-state") return;
            const next = validateState(d);
            if (!next) return;
            state = next;
            stateSeq++;
            results = new Map();
            lastPosted = "";
            win.clearTimeout(postTimer);
            postTimer = 0;
            if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", apply, { once: true });
            else apply();
        }

        win.addEventListener("message", onMessage);
        if (opts.exposeForTests) {
            win.__psCommentsTest = {
                root: () => root, host: () => host, repairs: () => repairs, results: () => results,
                indexBuilds: () => builds, layouts: () => layouts,
                pickerKeys: () => (picker ? picker.list.map((el) => el.getAttribute("data-k") || el.localName) : []),
            };
        }
    }

    return {
        normalizeChunks, normalizeText, sha256Hex, headTail, compactCell, cellsEqual, tableEvidenceEqual,
        sameIndexMatch, textAnchorResult, overrideUsable, anchorBytes, shrinkAnchor, validateState,
        partOf, isPart, hoverPartOf, allParts, captureTarget, capturePart, captureRange, resolveThread, invalidate, start,
    };
}

export const CANVAS_COMMENT_SCRIPT = "<script>(" + canvasCommentKit.toString() + ")().start(window);</script>";

const kit = canvasCommentKit();
export const normalizeChunks = kit.normalizeChunks;
export const normalizeText = kit.normalizeText;
export const sha256Hex = kit.sha256Hex;
export const headTail = kit.headTail;
export const compactCell = kit.compactCell;
export const cellsEqual = kit.cellsEqual;
export const tableEvidenceEqual = kit.tableEvidenceEqual;
export const sameIndexMatch = kit.sameIndexMatch;
export const textAnchorResult = kit.textAnchorResult;
export const overrideUsable = kit.overrideUsable;
export const anchorBytes = kit.anchorBytes;
export const shrinkAnchor = kit.shrinkAnchor;
export const validateState = kit.validateState;
