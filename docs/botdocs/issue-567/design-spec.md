# Issue #567 Design Spec — Mobile Composer Caret and Visual Viewport

> **Status:** Proposed · **Base:** `microsoft/PilotSwarm` `origin/main` @ `ca8b5fd5a` · **Owner:** `@affandar`

## Summary

On phones, opening or closing the keyboard can shift the portal shell off-screen, leave a black gap, and detach the blinking cursor below the composer. The mobile status row also stays visible during keyboard takeover and crowds the transcript. This change reconciles visual-viewport geometry across four browser states, hides the status row during takeover, and resyncs native caret geometry without losing text.

## Background

The portal shell fills the visible phone screen above the on-screen keyboard by setting two CSS custom properties on the shell and root element. When the user focuses the composer and the keyboard shrinks the viewport, keyboard takeover hides top chrome to keep the transcript visible.

| Name | Meaning |
|---|---|
| `--ps-app-top`, `--ps-app-height` | CSS custom properties that position and size the fixed `.portal-app-shell` and portalled phone overlays. |
| `reconcileVisualViewport` | Stateless pure function that computes `{ height, top, unscaled }` from layout viewport, visual viewport, scroll, and focus inputs. |
| `body.ps-kb-takeover` | Body class toggled while the on-screen keyboard shrinks the viewport and `.ps-prompt-input` has focus. |
| `.portal-mobile-status` | Dismissible phone status row rendered below `.portal-header`. |
| `resyncComposerCaret` | Helper that forces a layout read and, for non-empty text, a 1-char selection nudge on `.ps-prompt-input` while restoring selection and focus. |

## Repro

A phone user opens a chat session on a `393 x 852` iOS Safari screen and taps the composer box.

| Step | What happens | Shell and caret state |
|---|---|---|
| 1 | The page rests with no keyboard open. | `innerHeight = 852`, `vvHeight = 852`, `--ps-app-top = 0px`, `--ps-app-height = 852px`. |
| 2 | User taps `.ps-prompt-input` and the keyboard opens to `368px` height. | `vvHeight = 484`, `vvPageTop = 368`, `bodyTop = -368`, `vvOffsetTop = 192`, `scrollY = 0`, `scale = 1`. |
| 3 | The viewport hook reads only `visualViewport.offsetTop`. | `--ps-app-top = 192px`, `--ps-app-height = 484px`. Shell sits `176px` above the visual viewport top. |
| 4 | Keyboard takeover evaluates on a later frame and toggles `ps-kb-takeover` after paint. | Top `176px` of `.portal-app-shell` is clipped. A `176px` black gap opens above the keyboard. `.portal-mobile-status` stays visible (`35px`). |
| 5 | Native iOS caret layer keeps the pre-shift coordinates. | Blinking caret renders `~100px` below `.ps-prompt-input` inside the black gap (wrong). |

The user sees a clipped chat header, an empty black strip above the keyboard, and a leftover status bar. The blinking text cursor renders outside the input box.

## Why it happens

Four browser viewport and painting behaviors combine on iOS Safari and WKWebView.

1. **Pan under-report:** Focusing an input on an `overflow: hidden` root pans the visual viewport, raising `visualViewport.pageTop` and `-document.body.getBoundingClientRect().top` while `visualViewport.offsetTop` under-reports at `scale === 1`. Reading only `offsetTop` sets `--ps-app-top` too small, clipping the top of `.portal-app-shell` and leaving an equal black gap at the bottom.
2. **Double-offset on layout shrink:** With `interactive-widget=resizes-content`, Safari can shrink `window.innerHeight` to match `visualViewport.height` while still reporting a non-zero `visualViewport.offsetTop`. Applying that `offsetTop` pushes `.portal-app-shell` and the composer downward behind the keyboard.
3. **Post-keyboard height drift:** After dismissing the keyboard with no editable element focused at `scale === 1`, `visualViewport.height` can remain `24–80px` smaller than `window.innerHeight` and leave residual `window.scrollY`. Trusting `visualViewport.height` leaves a persistent bottom black strip.
4. **Post-paint chrome collapse and stale UIKit caret:** `useKeyboardTakeover` defers evaluation with `requestAnimationFrame` inside `useEffect`, and `PilotSwarmWebApp` toggles `body.ps-kb-takeover` in a post-paint `useEffect`. Hiding `.portal-header` and `.ps-toolbar.is-mobile` after focus moves `<textarea>` without refreshing iOS UIKit's native `UITextSelectionView`, and `.portal-mobile-status` is missing from the takeover hide rule.

## The fix

Compute `--ps-app-height` and `--ps-app-top` with `reconcileVisualViewport`, hide `.portal-mobile-status` under `body.ps-kb-takeover`, apply `ps-kb-takeover` synchronously in `useLayoutEffect`, and resync focused composer caret geometry on unscaled mobile viewports.

### Same repro with the fix

| Step | What happens | Shell and caret state |
|---|---|---|
| 1 | The page rests with no keyboard open. | `innerHeight = 852`, `vvHeight = 852`, `--ps-app-top = 0px`, `--ps-app-height = 852px`. |
| 2 | User taps `.ps-prompt-input` and the keyboard opens (`vvHeight = 484`, `vvOffsetTop = 192`, `vvPageTop = 368`, `bodyTop = -368`, `scrollY = 0`, `scale = 1`). | Viewport and takeover listeners run synchronously on the same frame on unscaled mobile screens. |
| 3 | **Now differs:** `reconcileVisualViewport` takes `max(offsetTop, pageTop - scrollY, -bodyTop - scrollY)` clamped to `[0, innerHeight - vvHeight]`. | `--ps-app-top = 368px`, `--ps-app-height = 484px`. Shell aligns to `[0, 484]` inside the visual viewport. |
| 4 | **Now differs:** `useLayoutEffect` adds `body.ps-kb-takeover` before paint and folds `.portal-header`, `.portal-mobile-status`, and `.ps-toolbar.is-mobile`. | Chat header stays visible at the top. Bottom sits flush above the keyboard with zero black gap. |
| 5 | **Now differs:** Empty composers avoid post-paint drift via steps 3–4 plus a layout read; non-empty composers also get a 1-char `setSelectionRange` nudge. | Caret aligns inside `.ps-prompt-input`. Draft text, selection range, and focus remain unchanged (right). |

### Second trace — layout-viewport shrink and post-keyboard drift

| Step | What happens | Reconciled result |
|---|---|---|
| 1 | Page rests at `393 x 852`. | `height = 852`, `top = 0`. |
| 2 | Keyboard opens with `resizes-content`: `innerHeight = 376`, `vvHeight = 376`, `vvOffsetTop = 98`, `scale = 1`. | Upper bound `innerHeight - vvHeight` is `0`, so `reconcileVisualViewport` returns `height = 376`, `top = 0`. |
| 3 | User closes keyboard (`focusout`, no editable element or iframe focused): `innerHeight = 852`, `vvHeight = 796`, `scrollY = 18`, `scale = 1`. | `focusout` settle resets `window.scrollTo(0, 0)`. `0 < 852 - 796 < 120` restores `height = 852`, `top = 0`. |

## What the fix does not cover

| Case | Behavior | Example |
|---|---|---|
| Pinch-zoomed viewports (`scale !== 1`) | Uses raw `visualViewport.height` and `visualViewport.offsetTop`, coalesces via `rAF`, and skips caret resync. | User zooms to `scale = 1.5`; `--ps-app-top` follows raw `offsetTop`. |
| Desktop viewports | Coalesces viewport events via `rAF` and skips `App`-level caret resync. | Desktop user resizes a `1440 x 900` window; zero `setSelectionRange` calls run. |
| Empty composer (`value === ""`) | Cannot move caret by 1 character without mutating `value` or blurring; relies on reconciled viewport geometry and synchronous `useLayoutEffect` takeover. | User taps an empty box; shell and chrome commit before first paint. |
| Focused iframe (`IFRAME`) | Treated by `mayHoldKeyboardFocus` as potentially owning keyboard focus, so unfocused-only drift restore and `scrollTo(0, 0)` stay off. | Focus moves into a canvas iframe with an iPad shortcut bar (`60px`); shell stays at `vvHeight`. |
| Residual drift `>= 120px` while unfocused | Keeps `visualViewport.height` so a still-open keyboard does not hide content behind it. | `innerHeight = 852`, `vvHeight = 480`, no input focused: shell stays `480px`. |
| Separate modal viewport trackers | `Modal`, `SessionSearchOverlay`, and `IconTooltip` keep their existing `visualViewport` listeners untouched. | Session search dialog keeps its own top/height math. |

## Rejected alternatives

| Alternative | Reason rejected |
|---|---|
| Remove `interactive-widget=resizes-content` from `index.html` | Breaks Android and Chromium keyboard layout resizing and violates existing browser tests. |
| Blur and re-focus `.ps-prompt-input` to reset UIKit caret | Blurring closes the iOS on-screen keyboard and interrupts typing. |
| Mutate `textarea.value` with a temporary space character | Corrupts browser undo history and interferes with IME composition and React controlled input state. |
| Rewrite `.portal-app-shell` to avoid `position: fixed` | Existing overlay and mobile-viewport E2E tests rely on fixed positioning driven by `--ps-app-top` and `--ps-app-height`. |

## Compatibility and risks

- **Existing surfaces:** `--ps-app-height` and `--ps-app-top` remain mirrored onto `document.documentElement.style` inside `App()` and `.portal-app-shell`. `evaluateKeyboardTakeover` keeps its signature and behavior.
- **IME composition safety:** One shared ref-counted tracker (`attachComposerCompositionTracker` and `requestComposerCaretResync`) skips `setSelectionRange` during composition. It replays a skipped resync at `compositionend` and resets on `focusout`.
- **Risk — selection collapse during caret resync:** For non-collapsed selections (`start !== end`), `resyncComposerCaret` nudges `end` while keeping `selectionStart` constant, then restores `(start, end, direction)`. This prevents `Composer`'s `selectionStart !== promptState.cursor` check from collapsing range selections.
- **Risk — eager bundle budget:** `packages/app/web/src/lib/visual-viewport.js` adds under `3 KB` of pure JavaScript, keeping `bundle-lazy-split.test.mjs` well below its cap.

## What this adds

| Kind | Name | Location |
|---|---|---|
| Module | `visual-viewport.js` | `packages/app/web/src/lib/visual-viewport.js` |
| Exports | `reconcileVisualViewport`, `isEditableElement`, `mayHoldKeyboardFocus`, `readBrowserViewportSample`, `VISUAL_VIEWPORT_SCALE_EPSILON`, `VISUAL_VIEWPORT_POST_KB_DRIFT_MAX_PX` | `packages/app/web/src/lib/visual-viewport.js` |
| Exports | `resyncComposerCaret`, `attachComposerCompositionTracker`, `requestComposerCaretResync` | `packages/app/ui/react/src/web-app.js` (re-exported via `pilotswarm/ui-react`) |
| CSS selector | `body.ps-kb-takeover .portal-mobile-status` | `packages/app/web/src/index.css` |
| Tests | Unit and Playwright E2E regression suites | `packages/app/web/test/mobile-visual-viewport.test.mjs`, `packages/app/ui/core/test/composer-caret-resync.test.mjs`, `packages/app/web/test/e2e/mobile-composer-viewport-caret.spec.mjs` |

## Rules relaxed for this change

None.

## Source References

| Claim | Repo | File and line | Commit |
|---|---|---|---|
| Viewport meta tag with `interactive-widget=resizes-content` | `microsoft/PilotSwarm` | `packages/app/web/index.html:5` | `ca8b5fd5a` |
| `useVisualViewportHeight` reads only `visualViewport.offsetTop` | `microsoft/PilotSwarm` | `packages/app/web/src/App.jsx:194-223` | `ca8b5fd5a` |
| `App` mirrors `--ps-app-height` and `--ps-app-top` onto `:root` | `microsoft/PilotSwarm` | `packages/app/web/src/App.jsx:1041-1068` | `ca8b5fd5a` |
| Root `overflow: hidden` and fixed `.portal-app-shell` | `microsoft/PilotSwarm` | `packages/app/web/src/index.css:252-345` | `ca8b5fd5a` |
| `body.ps-kb-takeover` hides header and toolbar but not `.portal-mobile-status` | `microsoft/PilotSwarm` | `packages/app/web/src/index.css:1056-1059` | `ca8b5fd5a` |
| Mobile media rule displays `.portal-mobile-status` | `microsoft/PilotSwarm` | `packages/app/web/src/index.css:1556-1563` | `ca8b5fd5a` |
| `useKeyboardTakeover` evaluates in `useEffect` on `rAF` | `microsoft/PilotSwarm` | `packages/app/ui/react/src/web-app.js:9194-9246` | `ca8b5fd5a` |
| `Composer` cursor sync checks `selectionStart !== promptState.cursor` | `microsoft/PilotSwarm` | `packages/app/ui/react/src/web-app.js:11970-11979` | `ca8b5fd5a` |
| `PilotSwarmWebApp` toggles `body.ps-kb-takeover` in `useEffect` | `microsoft/PilotSwarm` | `packages/app/ui/react/src/web-app.js:18440-18445` | `ca8b5fd5a` |
