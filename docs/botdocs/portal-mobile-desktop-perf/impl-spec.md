# Implementation specification: mobile and desktop portal responsiveness and UX

Status: Implemented on branch `waldemort/portal-mobile-desktop-perf`.

This specification maps each state, selector, component, CSS, and client-API change across `packages/app` and `packages/sdk/api`. Every change preserves existing reducer immutability and cross-surface selector contracts.

## Core state, controller, and API client changes

| Module | Behavior |
|---|---|
| `reducer.js`, `selectors.js` | Keep `pinnedIds`, `collapsedIds`, and unchanged `selectSessionRows` objects `===` stable across 1,500 sessions; compute `hasWaitingSession` in `O(1)` |
| `controller.js` | Skip `syncVisibleSessionDetails` while `ui.sessionListVisible` is `false`; hydrate up to 400 owner-visible `input_required` rows; guard stale detail merges |
| `transcript-blocks.js` | Merge historical `chatCallGroup` runs in one linear pass and memoize completed blocks across streaming deltas |
| `api-client.js` | Reconnect the live WebSocket on browser wake, preserve `forceRefresh = true` across interrupted `4401` renewals, and pause timers during `401`/`403` |
| `selectors.js` | Map phases to `○`, `✓`, `↪`, `⊘`, `✕`, and `✓✓` with `canSteer`, `canCancel`, `requestId`, and `replacesClientMessageId` |

## React workspace, scroll sync, and lazy bundle split

1. **Inline `OutboxStrip` and Steer Option B in `web-app.js`.** Render `OutboxStrip` inside `.ps-scroll-panel` via `scrollTail` instead of `.ps-panel-bottom-sticky`. Render icon-only `↪` and `✕` micro-actions on hover/touch, preserve `"waiting for sign-in"` on `pending` items, and render `[data-testid="queued-notice"]` plus `[data-testid="dismiss-undelivered"]` on `undelivered` items. Render `TurnControlItem` (`controlKind === "steer"`) as a user bubble with a `steer` pill and `✓` to `✓✓` receipts. Deduplicate any in-flight `OutboxStrip` item whose `requestId` or `replacesClientMessageId` already appears in the transcript.
2. **Jump to latest and `useScrollSync` guards in `web-app.js`.** Render `.ps-scroll-jump-anchor` and `[data-testid="jump-to-latest"]` when `stickyBottom && scrollShadow.up`, showing `jumpBadgeCount` when queued prompts sit below. In `useScrollSync`, clear `followBottom` only when `scrollTop` decreases from the previous observed `scrollTop`. Layout growth no longer unpins a reader at the bottom. Gate `.is-scrolled-up` bottom diffusion to actual element clipping (`lastElementChild.bottom > scroller.bottom + 1`).
3. **Mobile viewport, composer sizing, and ephemeral status in `App.jsx` and `web-app.js`.** Coalesce `visualViewport` bursts to one animation frame and prevent `0px` collapse during single-row backspace in `PromptComposer`. Invalidate cached row measurements on theme, font, or `touchScale` switches. Auto-dismiss non-error `.portal-mobile-status` notices after `3,200 ms` keyed by `ui.statusSeq`.
4. **Lazy surfaces in `admin-model-providers.js`, `admin-package-panes.js`, and `lazy-surfaces.browser.js`.** Extract `AdminModelProvidersSection`, `AdminPackageWorkspacePane`, `BudgetSheet`, `SheetField`, and `NativeTaskCard` into on-demand browser chunks, deferring `LazyMoaWorkspace` mount until first opened and pausing hidden `MoaDashboard` store subscriptions.

## Theme tokens and layout CSS

| File | Key implementation rules |
|---|---|
| `packages/app/ui/core/src/themes/clay.js` | Define **Kiln Espresso and Sand** (`#e8e2d8` paper, `#fcfaf6` ivory, `#f6f2eb` stone, `#cfc4b6` border, `#221c18` ink, `#8c4627` sienna accent, `#266d42` semantic green) with Geist Mono default |
| `packages/app/ui/core/src/themes/graphite.js` | Set subtle selected-row fill and `#171717` card fill (`>= 10` RGB step delta from `#212121` pane) |
| `packages/app/web/src/index.css` | Set Geist Mono `size-adjust: 94%`, compact `<= 600px` headers, apply Option C flush splits, and add `1px` top borders on flush session-pane bottom trays |
| `packages/app/web/src/moa/moa.css` | Theme Master of Agents headers per theme with `>= 4.5:1` status contrast and fixed `18px` narrow status-row min-height |

## File ownership

| File | Role |
|---|---|
| `packages/app/ui/core/src/controller.js:1` | Detail-sync gating, bounded `pendingQuestion` hydration, stale-response version guards |
| `packages/app/ui/core/src/reducer.js:1` | Stable `pinnedIds` / `collapsedIds` identity and `ui.statusSeq` counter |
| `packages/app/ui/core/src/selectors.js:1` | Per-session row memoization, receipt glyphs, `canSteer` / `canCancel`, steer deduplication metadata |
| `packages/app/ui/core/src/state.js:1` | Initial `ui.statusSeq` state field |
| `packages/app/ui/core/src/transcript-blocks.js:1` | Linear-pass `chatCallGroup` merging and block memoization |
| `packages/app/ui/core/src/themes/clay.js:1` | Kiln Espresso and Sand theme definition |
| `packages/app/ui/core/src/themes/graphite.js:1` | Graphite contrast and selection refinements |
| `packages/app/ui/react/src/web-app.js:1` | Inline `OutboxStrip`, Steer Option B, `Jump to latest`, `useScrollSync`, compact mobile header, relocated mobile Settings identity card |
| `packages/app/ui/react/src/admin-model-providers.js:1` | Extracted lazy Admin Model Providers section |
| `packages/app/ui/react/src/admin-package-panes.js:1` | Extracted lazy Admin Package Workspace pane |
| `packages/app/ui/react/src/lazy-surfaces.browser.js:1` | Dynamic browser chunk loaders |
| `packages/app/ui/react/src/lazy-surfaces.js:1` | Shared surface bindings for Node tests |
| `packages/app/ui/react/src/chat-call-line.js:1` | Memoized call-summary line props |
| `packages/app/ui/react/src/swipe-navigation.js:1` | Passive touch listener and host-element guard |
| `packages/app/ui/react/src/theme-sound-player.js:1` | Guarded Web Audio activation listener cleanup |
| `packages/app/web/index.html:1` | Preload hint for `/api/portal-config` |
| `packages/app/web/src/App.jsx:1` | Deferred `LazyMoaWorkspace` mount and `3.2 s` ephemeral mobile status hook |
| `packages/app/web/src/moa/MoaWorkspace.jsx:1` | Paused store subscription while Master of Agents is hidden |
| `packages/app/web/src/index.css:1` | Option C flush splits, Kiln Espresso Clay styles, inline outbox bubbles, Jump to latest, and session-pane delimiters |
| `packages/app/web/src/moa/moa.css:1` | High-contrast Master of Agents tile headers and zero-jump status rows |
| `packages/sdk/api/src/api-client.js:1` | Wake reconnect, `forceRefresh` preservation across `4401`, and `401`/`4403` pause guard |
