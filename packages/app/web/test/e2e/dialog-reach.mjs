// The dialog contract (owner, 2026-11-29 23:49Z, "I can't scroll this dialog up or down to see the start button"; review
// D6, D7): a dialog's frame is pinned (it never scrolls) and has exactly ONE scrolling body between its head and its
// actions, so its main action is always reachable. A list dialog scrolls its own list and details instead, never its frame.

/** The dialog sizes every audit runs at: [name, viewport, touch phone]. */
export const DIALOG_SIZES = [["320x640", { width: 320, height: 640 }, true], ["390x844", { width: 390, height: 844 }, true],
    ["844x390", { width: 844, height: 390 }, true], ["1440x900", { width: 1440, height: 900 }, false]];

/**
 * The open dialog's frame, scrolled to its end: { scrolls, regions, frameScrolls, reachable, oneRow, sideways, ... }.
 * `regions` counts every scroll container in the frame outside a list dialog's list/details grid (form fields aside);
 * `listRegions` counts those inside it.
 */
export async function dialogReach(dialog) {
    return dialog.evaluate((frame) => {
        const scrollsY = (element) => /auto|scroll/.test(getComputedStyle(element).overflowY);
        const all = [frame, ...frame.querySelectorAll("*")].filter((element) => !element.matches("textarea, select, input")
            && element.getClientRects().length && scrollsY(element));
        const inGrid = (element) => Boolean(element.parentElement?.closest(".ps-modal-grid"));
        const regions = all.filter((element) => !inGrid(element));
        const listRegions = all.filter(inGrid);
        const region = regions.find((element) => element !== frame) ?? null;
        for (const element of all) element.scrollTop = element.scrollHeight;
        const foot = [...frame.querySelectorAll(".ps-wf-dialog-foot button, .ps-modal-footer button, .ps-budget-sheet-foot button")]
            .filter((button) => button.getClientRects().length);
        const closeLike = (button) => button.matches(".ps-modal-close") || /^(Close|Close dialog)$/.test(button.getAttribute("aria-label") ?? "");
        const buttons = foot.length ? foot : [...frame.querySelectorAll("button")].filter((button) => button.getClientRects().length && !closeLike(button)
            && getComputedStyle(button).visibility !== "hidden" && !button.closest("[aria-hidden='true'], [role='tablist']"));
        // The main action: the footer's button that is not a way out (Start, not Cancel); a dialog with no footer (its
        // actions are in its body): the last one, at the end of the body.
        const primary = (foot.length ? buttons.find((button) => !/^(Cancel|Close|Back|Keep .*)$/.test(button.textContent.trim())) : null)
            ?? buttons.at(-1) ?? null;
        let reachable = false;
        if (primary) {
            const box = primary.getBoundingClientRect();
            const x = box.x + box.width / 2, y = box.y + box.height / 2;
            const hit = y >= 0 && y <= innerHeight && x >= 0 && x <= innerWidth ? document.elementFromPoint(x, y) : null;
            reachable = Boolean(hit && (hit === primary || primary.contains(hit)));
        }
        const head = frame.querySelector(":scope > .ps-modal-header, :scope > .ps-share-modal-head, :scope > .ps-canvas-share-title, :scope > .ps-budget-sheet-top");
        const title = head?.firstElementChild?.getBoundingClientRect();
        const closeButton = head?.querySelector("button")?.getBoundingClientRect();
        const box = frame.getBoundingClientRect();
        return { scrolls: Boolean(region && region.scrollHeight > region.clientHeight + 1), regions: regions.length, listRegions: listRegions.length,
            frameScrolls: regions.includes(frame), reachable, primary: primary?.textContent.trim() ?? null,
            oneRow: !closeButton || Boolean(title && closeButton.top < title.bottom && title.top < closeButton.bottom),
            sideways: all.some((element) => element.scrollWidth > element.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(element).overflowX)),
            frameTop: Math.round(box.top), frameBottom: Math.round(box.bottom), viewport: innerHeight };
    });
}

/** The contract, asserted: one body region (or a list dialog's own regions), a pinned frame on screen, the action in reach. */
export function expectDialogContract(expect, label, reach, { list = false, touch = false } = {}) {
    const detail = `${label}: ${JSON.stringify(reach)}`;
    expect(reach.frameScrolls, `${detail} — the frame never scrolls`).toBe(false);
    expect(reach.regions, `${detail} — ${list ? "no region outside the list and details" : "exactly one scrolling body"}`).toBe(list ? 0 : 1);
    if (list) expect(reach.listRegions, detail).toBeGreaterThan(0);
    expect(reach.reachable, `${detail} — the main action is reachable`).toBe(true);
    expect(reach.sideways, `${detail} — nothing runs sideways`).toBe(false);
    expect(reach.frameTop, detail).toBeGreaterThanOrEqual(0);
    expect(reach.frameBottom, detail).toBeLessThanOrEqual(reach.viewport);
    if (touch) expect(reach.oneRow, `${detail} — title and ✕ on one row`).toBe(true);
}
