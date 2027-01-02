# Mobile and desktop portal responsiveness, inline queue and Clay studio palette

Status: Implemented on branch `waldemort/portal-mobile-desktop-perf` from base `4fbf9d9b8f85e1223891e15e3de8498473216218`.

The browser portal previously re-rendered every session row on single-session updates, polled hidden details, and covered mobile chat with a sticky queued-prompt tray. This change cuts idle and active UI work, moves queued and steering prompts inline into the chat scroll stream, and refines Clay and Graphite chrome. All existing themes, keyboard shortcuts, and server turn-control contracts remain unchanged.

## Background

The browser portal shares state, reducer logic, and selectors across desktop workspace panes, Master of Agents tiles, and phone layouts.

| Term | Meaning |
|---|---|
| `sessionRow` | One rendered entry in the session list or picker |
| `outbox` | Client-side queue of pending, queued, steering, cancelling, or refused prompts |
| `followBottom` | Scroll state that keeps a chat pinned to new output until the reader scrolls up |
| `statusSeq` | Monotonic counter incremented on each mobile status notice |
| `lazySurface` | Optional UI module loaded on demand instead of in the startup bundle |

## Scenario before this change

Open a phone chat with 1,500 sessions loaded while an agent turn is running, then send a queued follow-up prompt.

| Step | Action | Previous behavior |
|---|---|---|
| 1 | One background session updates its timestamp | Every row in the 1,500-session list rebuilds its object and re-renders |
| 2 | The phone keyboard opens in Safari | Repeated `visualViewport` events resize root layout and reflow the composer on every frame |
| 3 | The user sends a second prompt while the turn runs | A sticky footer tray grows above the composer, shrinks the scroll viewport, and unpins `followBottom` |
| 4 | The user converts the prompt to steer | A steering notice stays pinned until manually dismissed, and both a right tray row and left block appear |

## Root causes

First, selectors rebuilt `pinnedIds`, `collapsedIds`, session rows, and merged tool-call transcript blocks on unrelated state ticks. Hidden session lists also continued polling visible-row details, and hidden Master of Agents views kept live store subscriptions active.

Second, placing `OutboxStrip` inside `.ps-panel-bottom-sticky` stole vertical space outside `.ps-scroll-panel`. When `.ps-panel-bottom-sticky` grew, `.ps-scroll-panel` shrank and fired a layout scroll event that cleared `followBottom`.

Third, Clay paired sage-green headers with reddish-terracotta accents, and Option C removed top borders from the bottom-left session controls and details box.

## Scenario with this change

Run the same phone and desktop workflow with this change applied.

| Step | Action | New behavior |
|---|---|---|
| 1 | One background session updates its timestamp | **Unchanged rows keep `===` object identity and skip React re-renders** |
| 2 | The phone keyboard opens in Safari | **`visualViewport` bursts coalesce to one animation frame and composer height updates without layout thrash** |
| 3 | The user sends a second prompt while the turn runs | **The prompt renders inline at the tail of `.ps-scroll-panel` with `○` then green `✓` receipts** |
| 4 | The user converts the prompt to steer | **The bubble stays right-aligned with a `steer` pill and `✓` to `✓✓` receipts, while `"Steer accepted"` auto-dismisses after 3.2 seconds** |

## Visual and interaction design

### Inline queue, steer Option B, and Jump to latest

Queued and steering items render at the tail of `.ps-scroll-panel` instead of inside `.ps-panel-bottom-sticky`. `.ps-panel-bottom-sticky` remains pinned at the bottom strictly for the live LLM status row and becomes transparent when empty.

| Prompt state | Glyph | Bubble or row style | Actions and labels |
|---|---|---|---|
| `pending` (local send) | `○` | User bubble in Clay and Graphite (`0.74` opacity; dashed border in Clay); inline row elsewhere | Icon-only `✕` cancel; shows `"waiting for sign-in"` when auth renews |
| `queued` (saved on server) | Green `✓` | Solid user bubble in Clay and Graphite; inline row elsewhere | Icon-only `↪` steer (while turn runs) and `✕` cancel |
| `steering` (injecting) | `↪` in selector, `✓` + `steer` pill in Option B bubble | Solid user bubble in Clay and Graphite; inline row elsewhere | Converted steers deduplicate the matching transcript steer item |
| `sent` / `delivered` | Green `✓✓` | Standard user bubble or inline user row; settled steers keep the `steer` pill | Read-only history item |
| `undelivered` | Red `✕` | Error-accented inline item with server refusal notice | `Dismiss` button clears the refused item |

When a reader scrolls up from the bottom of a sticky-bottom chat, a floating `↓` button (`data-testid="jump-to-latest"`) appears at the bottom-right corner. If outbox items wait below the fold, the button displays the queued count badge.

### Clay palette, compact phone banner, and session-pane delimiters

Clay switches from sage green to **Kiln Espresso and Sand**. It uses an espresso header (`#2d241f`), travertine chrome (`#e4dcd0`), sand panes (`#fcfaf6`), and sienna accents (`#8c4627`). Green (`#266d42`) appears only on semantic delivery and running indicators.

On phone viewports (`<= 600px`), the header compacts to one row with a `44x44 px` Settings cog. User identity and version metadata move into Settings.

On desktop, non-beveled themes use flush pane splits (Option C). Inside `.ps-session-pane`, `.ps-session-find-controls` and `.ps-session-detail-box` span wall-to-wall with `1px` top delimiters and stepped background tones.

## Startup bundle budget

Heavy secondary surfaces load on demand through `lazy-surfaces.js` and `lazy-surfaces.browser.js`: `Master of Agents`, `BudgetSheet`, `NativeTaskCard`, `AdminPackageWorkspacePane`, and `AdminModelProvidersSection`. Eager startup JavaScript totals `1,840,050` bytes, leaving `9,950` bytes below the `1,850,000`-byte ceiling.

## Scope boundaries and non-goals

- No database schema migration and no orchestration version bump are introduced.
- Wire protocol shapes and server-side turn-control semantics remain unchanged.
- Retro beveled themes (`win95`, `ms-dos`, `doom`, `winamp`) retain their classic beveled borders.

## Source references

| Area | File and line anchor | Base commit |
|---|---|---|
| Session row and pending-question hydration | `packages/app/ui/core/src/controller.js:1`, `packages/app/ui/core/src/selectors.js:1` | `4fbf9d9b8f85e1223891e15e3de8498473216218` |
| Transcript block memoization | `packages/app/ui/core/src/transcript-blocks.js:1` | `4fbf9d9b8f85e1223891e15e3de8498473216218` |
| Clay and Graphite theme definitions | `packages/app/ui/core/src/themes/clay.js:1`, `packages/app/ui/core/src/themes/graphite.js:1` | `4fbf9d9b8f85e1223891e15e3de8498473216218` |
| Inline outbox, Steer Option B, scroll sync, and lazy surfaces | `packages/app/ui/react/src/web-app.js:1`, `packages/app/ui/react/src/lazy-surfaces.browser.js:1` | `4fbf9d9b8f85e1223891e15e3de8498473216218` |
| Ephemeral mobile status and preloaded portal config | `packages/app/web/src/App.jsx:1`, `packages/app/web/index.html:1` | `4fbf9d9b8f85e1223891e15e3de8498473216218` |
| Flush pane splits, Clay tokens, and session-pane delimiters | `packages/app/web/src/index.css:1`, `packages/app/web/src/moa/moa.css:1` | `4fbf9d9b8f85e1223891e15e3de8498473216218` |
| WebSocket wake reconnect and auth-pause guard | `packages/sdk/api/src/api-client.js:1` | `4fbf9d9b8f85e1223891e15e3de8498473216218` |
