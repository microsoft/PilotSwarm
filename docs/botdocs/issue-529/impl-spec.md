# Issue 529 Implementation Spec

**Status:** Implemented
**Repo:** `microsoft/PilotSwarm` (`pilotswarm`)
**Base commit:** `498c7bf06d42a8119f0bb29878b5bf04380f0918` (`origin/main`)

## Summary

Three file edits portal both `.ps-share-overlay` dialogs to `document.body` and keep them above MoA dialogs. They also sync visual-viewport variables onto `:root` so phones frame the dialog inside the visible area.

## Ordered Changes

### Step 1: Portal `SessionLinkModal` and `SessionModifyModal` to `document.body`

| Item | Detail |
|---|---|
| File | `packages/app/ui/react/src/web-app.js` |
| Functions | `portalShareOverlay` (new module-local helper), `SessionLinkModal`, `SessionModifyModal` |
| Change | Wrap the returned `.ps-share-overlay` element in `createPortal(overlay, document.body)` when `document.body` exists. |

```js
function portalShareOverlay(overlay) {
    return typeof document !== "undefined" && document.body
        ? createPortal(overlay, document.body)
        : overlay;
}
```

1. In `SessionLinkModal`, assign the `.ps-share-overlay` element to `const overlay` and return `portalShareOverlay(overlay)`.
2. In `SessionModifyModal`, assign the `.ps-share-overlay` element to `const overlay` and return `portalShareOverlay(overlay)`.
3. Leave `CanvasShareDialog` unchanged so existing source-level tests stay exact.

### Step 2: Mirror `--ps-app-height` and `--ps-app-top` onto `document.documentElement`

| Item | Detail |
|---|---|
| File | `packages/app/web/src/App.jsx` |
| Function | `App` |
| Change | Sync `appViewport.height` and `appViewport.top` onto `document.documentElement.style` in `useLayoutEffect`. |

1. Keep `shellStyle` on `.portal-app-shell` unchanged.
2. Add a `React.useLayoutEffect` in `App` that sets `--ps-app-height` and `--ps-app-top` on `document.documentElement.style` whenever `appViewport` changes, and removes both properties on unmount.

### Step 3: Update `.ps-share-overlay` stacking and phone viewport framing

| Item | Detail |
|---|---|
| File | `packages/app/web/src/index.css` |
| Selectors | `.ps-share-overlay` (base rule and phone `@media` block) |
| Change | Raise `z-index` to `10100`; align phone overlay top and height to `--ps-app-top` and `--ps-app-height` with top safe-area padding. |

1. In base `.ps-share-overlay`, change `z-index: 1000;` to `z-index: 10100;` (above `.ps-moa-backdrop` at `10050`, below `.ps-icon-tooltip` at `100000`).
2. In the phone `@media` rule directly below `.ps-share-modal`, add:
   - `top: var(--ps-app-top, 0px);`
   - `bottom: auto;`
   - `height: var(--ps-app-height, 100%);`
   - `padding-top: max(12px, env(safe-area-inset-top));`
   - Keep `padding: 12px;` and `padding-bottom: max(12px, env(safe-area-inset-bottom));` intact.
3. Leave `.ps-share-modal` and `.ps-link-modal` height rules and their source order untouched so `theme-tokens.test.mjs` and `dialog-font-baseline.json` stay green.

### Step 4: Rebuild the web bundle

Run `npm run build` from the worktree root so `packages/app/web/dist` matches the edited sources before running Playwright specs.

## File Ownership

| File | Role |
|---|---|
| `packages/app/ui/react/src/web-app.js` | Portal `SessionLinkModal` and `SessionModifyModal` to `document.body`. |
| `packages/app/web/src/App.jsx` | Mirror `--ps-app-height` and `--ps-app-top` onto `:root`. |
| `packages/app/web/src/index.css` | Set `.ps-share-overlay` `z-index: 10100` and phone visual-viewport framing. |
| `packages/app/web/test/share-overlay-layering.test.mjs` | New unit test pinning portal mounting, `z-index` order, and CSS viewport rules. |
| `packages/app/web/test/e2e/phone-manage-session-dialog.spec.mjs` | New real-browser phone regression spec for Manage session and Link copied. |
