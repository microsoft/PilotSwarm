# Issue #567 Implementation Spec — Mobile Composer Caret and Visual Viewport

> **Status:** Proposed · **Base:** `microsoft/PilotSwarm` `origin/main` @ `ca8b5fd5a` · **Owner:** `@affandar`

## Summary

This plan implements issue #567 in four small steps across four product files without modifying any existing test file. Each step isolates pure logic for unit testing before wiring React layout effects and CSS rules.

## File Ownership

| Step | File | Action | Purpose |
|---|---|---|---|
| 1 | `packages/app/web/src/lib/visual-viewport.js` | Create | Pure `reconcileVisualViewport`, `isEditableElement`, and `readBrowserViewportSample`. |
| 2 | `packages/app/ui/react/src/web-app.js` | Edit | Export `resyncComposerCaret`; move `useKeyboardTakeover` and `ps-kb-takeover` toggle to `useLayoutEffect`. |
| 3 | `packages/app/web/src/App.jsx` | Edit | Wire `useVisualViewportHeight` to `reconcileVisualViewport`, add `focusout` scroll reset, and resync composer caret on viewport settle. |
| 4 | `packages/app/web/src/index.css` | Edit | Fold `.portal-mobile-status` under `body.ps-kb-takeover`. |

## Ordered Implementation Steps

| Branch | Condition (`scale === 1`) | Returned `{ height, top }` |
|---|---|---|
| No visual viewport | `vvHeight <= 0` or missing | `{ height: round(innerHeight), top: 0 }` |
| Post-keyboard drift | `!editableFocused` and `0 < innerHeight - vvHeight < 120` | `{ height: round(innerHeight), top: 0 }` |
| Layout shrink (`resizes-content`) | `abs(innerHeight - vvHeight) <= 4` (or `<= 16` after `>= 100px` layout shrink) | `{ height: round(vvHeight), top: 0 }` |
| Pan / Bug 311821 | Unscaled shrink with pan | `{ height: round(vvHeight), top: round(max(0, offsetTop, pageTop - scrollY, -bodyTop - scrollY)) }` |
| Pinch-zoomed | `abs(scale - 1) > 0.02` | `{ height: round(vvHeight), top: round(max(0, offsetTop)) }` |

### Step 1 — Create `packages/app/web/src/lib/visual-viewport.js`

1. Export constants: `VISUAL_VIEWPORT_SCALE_EPSILON = 0.02`, `VISUAL_VIEWPORT_WIDTH_TOLERANCE_PX = 2`, `VISUAL_VIEWPORT_LAYOUT_MATCH_TOLERANCE_PX = 4`, `VISUAL_VIEWPORT_LAYOUT_SHRINK_TOLERANCE_PX = 16`, `VISUAL_VIEWPORT_LAYOUT_SHRINK_MIN_PX = 100`, and `VISUAL_VIEWPORT_POST_KB_DRIFT_MAX_PX = 120`.
2. Export `isEditableElement(element)`. Return `true` for enabled `<textarea>`, text-accepting `<input>` elements, and `contenteditable` elements. Return `false` for non-text inputs (`button`, `checkbox`, `radio`, `file`, `range`, `submit`, `reset`, `hidden`, `image`, `color`).
3. Export `reconcileVisualViewport(baseline, sample)` returning `{ baseline, height, top }`:
   - Reset `baseline` to `{ width, innerHeight }` when `baseline` is null or width changes by more than `2px`. Otherwise raise `baseline.innerHeight` when `innerHeight` grows.
   - If `vvHeight` is missing or `<= 0`, return `{ baseline: nextBaseline, height: Math.round(innerHeight), top: 0 }`.
   - Compute `unscaled = Math.abs(vvScale - 1) <= 0.02`.
   - If `unscaled` and `!editableFocused` and `0 < innerHeight - vvHeight < 120`, return `height = Math.round(innerHeight)` and `top = 0`.
   - Compute `layoutShrunk = nextBaseline.innerHeight - innerHeight >= 100`.
   - If `unscaled` and (`Math.abs(innerHeight - vvHeight) <= 4` or (`layoutShrunk` and `Math.abs(innerHeight - vvHeight) <= 16`)), return `height = Math.round(vvHeight)` and `top = 0`.
   - Otherwise return `height = Math.round(vvHeight)`. If `unscaled`, compute `top = Math.round(Math.max(0, vvOffsetTop, vvPageTop - scrollY, -bodyTop - scrollY))`. If scaled, compute `top = Math.round(Math.max(0, vvOffsetTop))`.
4. Export `readBrowserViewportSample(win, doc)` to read `window` and `document` fields safely into the `sample` object.

### Step 2 — Update `packages/app/ui/react/src/web-app.js`

1. Add and export `resyncComposerCaret(element, { isComposing = false, focusSelector = ".ps-prompt-input" } = {})`:
   - Return `false` when `element` is missing, disabled, not `document.activeElement`, or fails `element.matches(focusSelector)`.
   - Save `prevScrollTop`, `prevScrollLeft`, and `prevTransform`.
   - Toggle `element.style.transform = "translate3d(0, 0, 0)"`, read `element.offsetHeight`, and restore `element.style.transform = prevTransform`.
   - If `!isComposing` and `typeof element.setSelectionRange === "function"`:
     - Read `start = element.selectionStart`, `end = element.selectionEnd`, `dir = element.selectionDirection || "none"`, and `len = element.value.length`.
     - If `len === 0`, call `element.setSelectionRange(0, 0)`.
     - Else if `start !== end`, call `element.setSelectionRange(start, end > start ? end - 1 : end, dir)` then `element.setSelectionRange(start, end, dir)`.
     - Else compute `alt = start > 0 ? start - 1 : 1`, call `element.setSelectionRange(alt, alt, dir)`, then `element.setSelectionRange(start, end, dir)`.
   - Restore `element.scrollTop = prevScrollTop` and `element.scrollLeft = prevScrollLeft`. Return `true`.
2. Update `useKeyboardTakeover`:
   - Replace `React.useEffect` with `React.useLayoutEffect`.
   - Run `evaluate` synchronously on `viewport` `resize`, `window` `resize`, and `window` `focusin`.
   - Keep `requestAnimationFrame` deferral only for `focusout`, cancelling any pending frame on synchronous events or cleanup.
3. Update `PilotSwarmWebApp`:
   - Track IME composition state in a ref with `compositionstart` and `compositionend` listeners.
   - Replace the `ps-kb-takeover` `React.useEffect` with `React.useLayoutEffect`.
   - After `document.body.classList.toggle("ps-kb-takeover", keyboardTakeover)`, resync the focused composer caret immediately and on one follow-up `requestAnimationFrame` whenever `keyboardTakeover` changes while `.ps-prompt-input` has focus.

### Step 3 — Update `packages/app/web/src/App.jsx`

1. Import `isEditableElement`, `readBrowserViewportSample`, and `reconcileVisualViewport` from `./lib/visual-viewport.js`, and import `resyncComposerCaret` from `pilotswarm/ui-react`.
2. Update `useVisualViewportHeight()`:
   - Store viewport baseline in `baselineRef`.
   - Update `{ height, top }` synchronously on `window` `resize`, `window` `scroll`, `visualViewport` `resize`, `visualViewport` `scroll`, and `window` `focusin`.
   - On `focusout`, schedule a `requestAnimationFrame` update and a `150ms` settle timer. On settle, if no editable element is focused, call `window.scrollTo(0, 0)` when `window.scrollY !== 0` and re-run `update()`. Cancel the settle timer on `focusin` and cleanup.
3. Keep `App()` mirroring `--ps-app-height` and `--ps-app-top` onto `document.documentElement.style` and `.portal-app-shell` in `useLayoutEffect`.
4. Track IME composition in a ref. When `appViewport.height` or `appViewport.top` changes while `.ps-prompt-input` is focused, call `resyncComposerCaret` immediately and once after a `120ms` settle timeout (cancelled on next change or cleanup).

### Step 4 — Update `packages/app/web/src/index.css`

1. Add `body.ps-kb-takeover .portal-mobile-status` to the `body.ps-kb-takeover` `display: none;` selector list alongside `.portal-header` and `.ps-toolbar.is-mobile`.

## Verification Order

1. Commit `design-spec.md`, `impl-spec.md`, and `test-spec.md` before changing product code.
2. Add the new unit and Playwright tests from `test-spec.md` and verify each fails on `ca8b5fd5a` (RED).
3. Apply Steps 1–4, rebuild the web bundle, and run all targeted unit and Playwright E2E suites until every test passes (GREEN).
