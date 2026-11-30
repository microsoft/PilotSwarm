import fs from "node:fs";
// The dialog contract (owner, 2026-11-29 23:49Z, "I can't scroll this dialog up or down to see the start button"; review
// D6, D7): a dialog's frame is pinned (it never scrolls) and has exactly ONE scrolling body between its head and its
// actions, so its main action is always reachable. A list dialog scrolls its own list and details instead, never its frame.

/** The dialog sizes every audit runs at: [name, viewport, touch phone]. */
export const DIALOG_SIZES = [["320x640", { width: 320, height: 640 }, true], ["390x844", { width: 390, height: 844 }, true],
    ["844x390", { width: 844, height: 390 }, true], ["1440x900", { width: 1440, height: 900 }, false]];

/** The selectors of a dialog's parts, by its shell (each dialog names its own body and action on top of these). */
export const SHELLS = {
    workflow: { head: ":scope > .ps-modal-header", title: ".ps-modal-title", close: ".ps-modal-close", body: ":scope > .ps-wf-dialog-body", foot: ":scope > .ps-wf-dialog-foot" },
    modal: { head: ":scope > .ps-modal-header", title: ".ps-modal-title", close: ".ps-modal-close", foot: ":scope > .ps-modal-footer" },
    list: { head: ":scope > .ps-modal-header", title: ".ps-modal-title", close: ".ps-modal-close", body: ".ps-modal-grid .ps-modal-list", foot: ":scope > .ps-modal-footer",
        action: ":scope > .ps-modal-footer .is-primary", list: true },
    share: { head: ":scope > .ps-share-modal-head", title: ":scope > .ps-share-modal-head > span", close: ":scope > .ps-share-modal-head > .ps-modal-close" },
};

/**
 * The open dialog, measured through its named parts ({ head, title, close, body, foot?, action, list? }, selectors
 * within the frame): every part found, the scroll regions (every overflow-y auto/scroll container in the frame, form
 * fields aside; a list dialog's list and details apart), whether its body really scrolls (scrollTop moves) while the
 * frame, head and foot stay where they were, and whether its action can be pressed once the body brings it into view.
 */
export async function dialogReach(dialog, parts) {
    return dialog.evaluate((frame, sel) => {
        const find = (selector) => (selector ? frame.querySelector(selector) : null);
        const found = { head: find(sel.head), title: find(sel.title), close: find(sel.close), body: find(sel.body), action: find(sel.action),
            ...(sel.foot ? { foot: find(sel.foot) } : {}) };
        const missing = Object.entries(found).filter(([, element]) => !element || !element.getClientRects().length).map(([name]) => name);
        if (missing.length) return { missing };
        const { head, title, close, body, action, foot = null } = found;
        const scrollsY = (element) => /auto|scroll/.test(getComputedStyle(element).overflowY);
        const all = [frame, ...frame.querySelectorAll("*")].filter((element) => !element.matches("textarea, select, input")
            && element.getClientRects().length && scrollsY(element));
        const inGrid = (element) => Boolean(element.parentElement?.closest(".ps-modal-grid"));
        const regions = all.filter((element) => !inGrid(element));
        const rect = (element) => { const box = element.getBoundingClientRect(); return [box.x, box.y, box.width, box.height].map((value) => Math.round(value * 10) / 10); };
        const still = () => JSON.stringify([rect(frame), rect(head), foot ? rect(foot) : null]);
        const tall = body.scrollHeight > body.clientHeight + 1;
        body.scrollTop = 0;
        const before = still();
        body.scrollTop = body.scrollHeight;
        const moved = body.scrollTop > 0;
        const pinned = still() === before;
        // The action: in the body, scrolled to the body's top edge; in the foot, where it is.
        if (body.contains(action)) body.scrollTop += action.getBoundingClientRect().top - body.getBoundingClientRect().top - 4;
        const box = action.getBoundingClientRect();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        const hit = y >= 0 && y <= innerHeight && x >= 0 && x <= innerWidth ? document.elementFromPoint(x, y) : null;
        const titleBox = title.getBoundingClientRect(), closeBox = close.getBoundingClientRect();
        const frameBox = frame.getBoundingClientRect();
        return { missing: [], tall, moved, pinned, regions: regions.length, listRegions: all.length - regions.length,
            bodyIsRegion: sel.list ? all.includes(body) && inGrid(body) : regions.length === 1 && regions[0] === body,
            frameScrolls: regions.includes(frame), reachable: Boolean(hit && (hit === action || action.contains(hit))), action: action.textContent.trim().slice(0, 32),
            enabled: !action.matches(":disabled") && action.getAttribute("aria-disabled") !== "true",
            oneRow: closeBox.top < titleBox.bottom && titleBox.top < closeBox.bottom,
            closeSize: [Math.round(closeBox.width * 10) / 10, Math.round(closeBox.height * 10) / 10],
            sideways: all.some((element) => element.scrollWidth > element.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(element).overflowX)),
            sidewaysWho: all.filter((element) => element.scrollWidth > element.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(element).overflowX))
                .map((element) => `${element.tagName.toLowerCase()}.${[...element.classList].join(".")} ${element.scrollWidth}>${element.clientWidth}`),
            frameTop: Math.round(frameBox.top), frameBottom: Math.round(frameBox.bottom), viewport: innerHeight };
    }, parts);
}

/**
 * The contract, asserted: every named part is there; the frame never scrolls; the body is the one scrolling region (a
 * list dialog: its list, and nothing outside the list and details); a body taller than its room scrolls while the frame,
 * head and foot stay still (`mustScroll`: a fixture made to overflow); the action is in reach; the frame is on screen.
 */
export function expectDialogContract(expect, label, reach, { list = false, touch = false, mustScroll = false, oneRow = touch, actionDisabled = null } = {}) {
    // Soft: every broken rule is reported, and the test still fails on any of them.
    const soft = expect.soft;
    const detail = `${label}: ${JSON.stringify(reach)}`;
    soft(reach.missing, `${detail} — every named part is there`).toEqual([]);
    soft(reach.frameScrolls, `${detail} — the frame never scrolls`).toBe(false);
    soft(reach.regions, `${detail} — ${list ? "no region outside the list and details" : "exactly one scrolling region"}`).toBe(list ? 0 : 1);
    soft(reach.bodyIsRegion, `${detail} — the named body is the scrolling region`).toBe(true);
    if (mustScroll) soft(reach.tall, `${detail} — the fixture overflows its body`).toBe(true);
    if (reach.tall) {
        soft(reach.moved, `${detail} — scrolling moves the body`).toBe(true);
        soft(reach.pinned, `${detail} — the frame, head and foot stay still`).toBe(true);
    }
    soft(reach.reachable, `${detail} — the action is reachable`).toBe(true);
    // The action can be used, unless the dialog names, on purpose, why it is off in this state (`actionDisabled`).
    soft(reach.enabled, `${detail} — the action is ${actionDisabled ? `off on purpose: ${actionDisabled}` : "enabled"}`).toBe(!actionDisabled);
    soft(reach.sideways, `${detail} — nothing runs sideways`).toBe(false);
    soft(reach.frameTop, detail).toBeGreaterThanOrEqual(0);
    soft(reach.frameBottom, detail).toBeLessThanOrEqual(reach.viewport);
    if (oneRow) soft(reach.oneRow, `${detail} — title and ✕ on one row`).toBe(true);
    // UX test 2026-11-30: on a touch screen ✕ is a 44 x 44 px target (Manage session's was 41 px wide at 320 px).
    if (touch) soft(Math.min(...reach.closeSize ?? [0]), `${detail} — ✕ is 44 x 44 px`).toBeGreaterThanOrEqual(43.5);
}

/**
 * Every visible text element and form field of a dialog shell, at its size now and with the phone's dialog shrink
 * (`--ps-dialog-shrink`, 1 px on phones) taken off: [{ what, on, off, field }]. On a phone each text is 1 px smaller
 * (on = off - 1) and a field keeps the 16 px floor; on a desktop the two are the same.
 */
export async function dialogFontShift(dialog) {
    return dialog.evaluate((frame) => {
        const parts = [frame, ...frame.querySelectorAll("*")].filter((element) => element.getClientRects().length
            && getComputedStyle(element).visibility !== "hidden" && !element.closest("[aria-hidden='true'], svg")
            && (element.matches("input:not([type=checkbox]):not([type=radio]), select, textarea")
                || [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim())));
        const sizes = () => parts.map((element) => parseFloat(getComputedStyle(element).fontSize));
        const on = sizes();
        frame.style.setProperty("--ps-dialog-shrink", "0px");
        const off = sizes();
        frame.style.removeProperty("--ps-dialog-shrink");
        return parts.map((element, index) => ({ key: element.matches("input, select, textarea")
            ? `field:${element.tagName.toLowerCase()}.${[...element.classList].join(".")}`
            : [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join("").replace(/\s+/g, " ").trim().slice(0, 40).replace(/\d+/g, "#"),
            what: `${element.tagName.toLowerCase()}.${[...element.classList].join(".")} "${(element.textContent || element.value || "").trim().slice(0, 24)}"`,
            on: on[index], off: off[index], field: element.matches("input, select, textarea") }));
    });
}

const BASELINE = JSON.parse(fs.readFileSync(new URL("./dialog-font-baseline.json", import.meta.url), "utf8"));

/**
 * The phone rule, asserted over a shell's parts against the sizes the same dialog had before this change
 * (dialog-font-baseline.json, recorded from the base build with PS_DIALOG_AUDIT): on a phone, each part's size without the
 * shrink is its base size and each text is exactly 1 px smaller, each field 16 px or more; on a desktop, each size is its
 * base size. `name` is the dialog's baseline entry, "<dialog>|<size>".
 */
export function expectPhoneFontShift(expect, name, parts, { phone }) {
    // Soft: every broken rule is reported, and the test still fails on any of them.
    const soft = expect.soft;
    soft(parts.length, `${name}: it has text`).toBeGreaterThan(0);
    const base = BASELINE[name];
    soft(base, `${name}: a baseline from the base build`).toBeTruthy();
    const sizes = new Map();
    for (const [key, px] of base ?? []) sizes.set(key, [...(sizes.get(key) ?? []), px]);
    const same = (a, b) => Math.abs(a - b) <= 0.02;
    const wrong = parts.filter(({ key, on, off, field }) => {
        const was = sizes.get(key);
        if (!was) return true;
        if (!phone) return !was.some((px) => same(px, on));
        if (field) return !(on >= 16 && on <= Math.max(16, off));
        return !was.some((px) => same(px, off)) || !same(off - on, 1);
    });
    soft(wrong, `${name}: ${phone ? "each text 1 px under its base size, fields 16 px or more" : "each size as on the base build"}`).toEqual([]);
}
