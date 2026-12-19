# Issue #567 Implementation Spec — Mobile Composer Caret and Visual Viewport

> **Status:** Proposed · **Base:** `microsoft/PilotSwarm` `origin/main` @ `ca8b5fd5a` · **Owner:** `@affandar`

## Summary

This plan implements issue #567 in four small steps across four product files without modifying any existing test file. Each step isolates pure logic for unit testing before wiring React layout effects and CSS rules.

## File Ownership

| Step | File | Action | Purpose |
|---|---|---|---|
| 1 | `packages/app/web/src/lib/visual-viewport.js` | Create | Stateless `reconcileVisualViewport`, `isEditableElement`, `mayHoldKeyboardFocus`, and `readBrowserViewportSample`. |
| 2 | `packages/app/ui/react/src/web-app.js` | Edit | Export `resyncComposerCaret`, `attachComposerCompositionTracker`, and `requestComposerCaretResync`; move `useKeyboardTakeover` and `ps-kb-takeover` toggle to `useLayoutEffect`. |
| 3 | `packages/app/web/src/App.jsx` | Edit | Wire `useVisualViewportHeight` to `reconcileVisualViewport`, add `focusout` scroll reset, gate synchronous updates and caret resync to unscaled mobile viewports. |
| 4 | `packages/app/web/src/index.css` | Edit | Fold `.portal-mobile-status` under `body.ps-kb-takeover` and update the takeover comment. |

## Ordered Implementation Steps

| Branch | Condition | Returned `{ height, top, unscaled }` |
|---|---|---|
| No visual viewport | `vvHeight <= 0` or missing | `{ height: round(innerHeight), top: 0, unscaled }` |
| Pinch-zoomed | `abs(scale - 1) > 0.02` | `{ height: round(vvHeight), top: round(max(0, offsetTop)), unscaled: false }` |
| Post-keyboard drift | Unscaled, `!editableFocused`, `0 < innerHeight - vvHeight < 120` | `{ height: round(innerHeight), top: 0, unscaled: true }` |
| Unscaled pan & layout shrink | Unscaled otherwise (`maxTop = max(0, innerHeight - vvHeight)`) | `{ height: round(vvHeight), top: round(min(max(0, offsetTop, pageTop - scrollY, -bodyTop - scrollY), maxTop)), unscaled: true }` |

### Step 1 — Create `packages/app/web/src/lib/visual-viewport.js`

1. Export constants `VISUAL_VIEWPORT_SCALE_EPSILON = 0.02` and `VISUAL_VIEWPORT_POST_KB_DRIFT_MAX_PX = 120`.
2. Export `isEditableElement(element)` unwrapping open shadow roots. Return `true` for enabled `<textarea>`, text-accepting `<input>`, and `contenteditable` elements, and `false` for non-text inputs.
3. Export `mayHoldKeyboardFocus(element)` returning `true` for `isEditableElement(element)` or a focused `IFRAME`.
4. Export stateless `reconcileVisualViewport(sample)` returning `{ height, top, unscaled }` per the branch table above. Clamping `top` to `[0, innerHeight - vvHeight]` at `scale === 1` zeroes stale `offsetTop` under `resizes-content` while keeping valid offsets when `innerHeight > vvHeight`.
5. Export `readBrowserViewportSample(win, doc)` setting `editableFocused` via `mayHoldKeyboardFocus(doc?.activeElement)`.

### Step 2 — Update `packages/app/ui/react/src/web-app.js`

1. Add and export `resyncComposerCaret(element, { isComposing = false, focusSelector = ".ps-prompt-input" } = {})` above `useKeyboardTakeover`'s JSDoc block:
   - Return `false` when `element` is missing, disabled, not `document.activeElement`, or fails `element.matches(focusSelector)`.
   - Save `prevScrollTop` and `prevScrollLeft`, and force a synchronous layout read (`void element.offsetHeight`).
   - If `!isComposing` and `typeof element.setSelectionRange === "function"`:
     - If `len === 0`, call `element.setSelectionRange(0, 0, dir)`.
     - Else if `start !== end`, call `element.setSelectionRange(start, end > start ? end - 1 : end, dir)` then `element.setSelectionRange(start, end, dir)`.
     - Else compute `alt = start > 0 ? start - 1 : 1`, call `element.setSelectionRange(alt, alt, dir)`, then `element.setSelectionRange(start, end, dir)`.
   - Restore `scrollTop` and `scrollLeft`. Return `true`.
2. Export one shared ref-counted IME composition tracker (`attachComposerCompositionTracker`, `requestComposerCaretResync`):
   - `compositionstart` increments the composition count; `compositionend` decrements it and replays any pending `resyncComposerCaret` when the count reaches `0`.
   - `focusout` resets the count and clears any pending resync so a missed `compositionend` never wedges the tracker.
3. Update `useKeyboardTakeover` to use `React.useLayoutEffect`, running `evaluate` synchronously on `viewport` `resize`, `window` `resize`, and `focusin`, and deferring only `focusout` via `requestAnimationFrame`.
4. Update `PilotSwarmWebApp` to attach the shared composition tracker and toggle `body.ps-kb-takeover` in `React.useLayoutEffect`, calling `requestComposerCaretResync` immediately and on one follow-up `requestAnimationFrame` on transitions.

### Step 3 — Update `packages/app/web/src/App.jsx`

1. Import `VISUAL_VIEWPORT_SCALE_EPSILON`, `mayHoldKeyboardFocus`, `readBrowserViewportSample`, and `reconcileVisualViewport` from `./lib/visual-viewport.js`, and import `attachComposerCompositionTracker` and `requestComposerCaretResync` from `pilotswarm/ui-react`.
2. Update `useVisualViewportHeight()`:
   - Run `update()` synchronously on unscaled mobile viewports (`matchesMobileViewport()` and `scale === 1`); coalesce via `requestAnimationFrame` on desktop and during pinch-zoom.
   - On `focusout`, schedule a `requestAnimationFrame` update and a `150ms` settle timer. On settle, if `!mayHoldKeyboardFocus(document.activeElement)`, reset non-zero `window.scrollY` with `window.scrollTo(0, 0)` and call `update()`. Cancel the settle timer on `focusin` and cleanup.
3. Keep `App()` mirroring `--ps-app-height` and `--ps-app-top` onto `document.documentElement.style` and `.portal-app-shell` in `useLayoutEffect`.
4. Attach the shared composition tracker. When `appViewport.height` or `appViewport.top` changes on an unscaled mobile viewport, call `requestComposerCaretResync` immediately and once after a `120ms` settle timeout.

### Step 4 — Update `packages/app/web/src/index.css`

1. Add `body.ps-kb-takeover .portal-mobile-status` to the `body.ps-kb-takeover` `display: none;` rule and update the comment above it to mention the mobile status row.
