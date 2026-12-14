# Issue 529 Design Spec: Phone Manage Session Dialog Layering and Viewport Fit

**Status:** Implemented
**Repo:** `microsoft/PilotSwarm` (`pilotswarm`)
**Base commit:** `498c7bf06d42a8119f0bb29878b5bf04380f0918` (`origin/main`)
**Owner:** `@affandar`

## (a) Summary

On a phone, the Manage session dialog can open with its title and Close button hidden behind the portal header and toolbar. The dialog overlay renders inside the session slide-over instead of on `document.body`, trapping it in a clipped pane layer and ignoring visual-viewport pans. This fix portals both shared-overlay session dialogs to `document.body` and raises their layer above MoA dialogs. On phones, the overlay also tracks the visible viewport box.

## (b) Background

The portal renders a top header, a mobile status strip, a toolbar, and a workspace area below them. On phones, the Sessions button opens a slide-over drawer inside the workspace, and that drawer holds the session list and its action buttons.

| Name | Meaning |
|---|---|
| `.ps-share-overlay` | The full-screen backdrop used by Manage session and Link copied. |
| `.ps-mobile-session-slideover` | The phone session drawer (`position: absolute; z-index: 31`). |
| `.ps-workspace` / `.ps-mobile-workspace` | The workspace box below the toolbar (`position: relative; overflow: hidden`). |
| `--ps-app-top` / `--ps-app-height` | CSS variables tracking `window.visualViewport` top offset and height. |
| `.ps-moa-backdrop` | The Master of Agents dialog layer (`z-index: 10050`, mounted on `document.body`). |

## (c) Repro

Viewport: `390 x 664` touch phone (iPhone Safari portrait with browser bars visible) and a two-line `"Next turn will use ..."` status strip.

| Step | What happens | State after step |
|---|---|---|
| 1 | Open the portal on a phone with a two-line status notice showing. | Header (`0..58 px`), notice (`58..104 px`), toolbar (`112..156 px`), workspace (`164..662 px`). |
| 2 | Tap Sessions to open the slide-over drawer. | `.ps-mobile-session-slideover.is-open` spans `y = 164..662 px` at `z-index: 31`. |
| 3 | Tap Manage session in the slide-over header. | `.ps-share-overlay` renders inside `.ps-mobile-session-slideover`, not on `document.body`. |
| 4 | The dialog centers its `540 px` modal inside the `664 px` viewport. | Modal spans `y = 62..602 px`; head spans `75..119 px`; tabs span `131..170 px`. |
| 5 | WebKit clips the fixed layer to `.ps-mobile-workspace` (`y >= 164 px`). | Head (`75..119 px`) is hidden; tabs (`131..170 px`) are cut off; Close cannot be tapped. |

The user sees the portal header, two-line notice, and toolbar at the top, a cut-off tab bar below them, and no Close button.

## (d) Why it happens

Both `SessionModifyModal` (Manage session) and `SessionLinkModal` (Link copied) return `.ps-share-overlay` directly inside `SessionPane`. Unlike `CanvasShareDialog` and the workflow dialogs, neither component calls `createPortal(overlay, document.body)`.

Three faults follow from that placement:

1. **Inferred WebKit overflow clipping (related to WebKit Bug 160953).** `.ps-mobile-workspace` and `.ps-workspace` set `position: relative` and `overflow: hidden`. Their child `.ps-mobile-session-slideover` sets `position: absolute` and `z-index: 31`. In iPhone Safari, this ancestor chain is inferred to clip the `position: fixed` overlay to the workspace box (`y >= 164 px`). WebKit system libraries are absent in this Linux builder, so WebKit was not run locally.
2. **Stacking-context trap in all browsers.** `.ps-share-overlay` sets `z-index: 1000`, but `.ps-mobile-session-slideover` traps it inside `z-index: 31` (and `.ps-chat-focus-overlay` traps it inside `z-index: 6`). Any root or sibling layer above `31` paints over the dialog, and a slide-over `transform` during animation captures `position: fixed` inside the `86%`-wide drawer.
3. **Visual-viewport drift on phones.** `.ps-share-overlay` uses `inset: 0` with no `--ps-app-top` or `--ps-app-height` tracking and no `env(safe-area-inset-top)`. When iOS Safari shrinks or pans `window.visualViewport`, `.portal-app-shell` follows `--ps-app-top`, while `.ps-share-overlay` stays at layout `top: 0` and pushes its head above the visible window.

## (e) The fix

Portal `.ps-share-overlay` to `document.body` in both `SessionModifyModal` and `SessionLinkModal`, and raise its `z-index` to `10100`. Mirror `--ps-app-top` and `--ps-app-height` onto `:root` so phones pin the overlay to the visible box.

| Step | What happens | State after step |
|---|---|---|
| 1 | Open the portal on a phone with a two-line status notice showing. | `:root` carries `--ps-app-top: 0px` and `--ps-app-height: 664px`. |
| 2 | Tap Sessions to open the slide-over drawer. | `.ps-mobile-session-slideover.is-open` spans `y = 164..662 px`. |
| 3 | **Tap Manage session (changed).** | `createPortal` mounts `.ps-share-overlay` directly on `document.body` at `z-index: 10100`. |
| 4 | The overlay fills `[0, 664 px]` above the header and toolbar. | Modal spans `y = 62..602 px`; head spans `75..119 px`; tabs span `131..170 px`. |
| 5 | **No clipping or pane stacking context wraps the overlay (changed).** | Title and Close button are visible, unobstructed, top hit targets, and Close dismisses the dialog. |

### Second path: iOS visual-viewport pan and shrink

| Step | What happens | State after step |
|---|---|---|
| 1 | Open Manage session on a `390 x 844` phone. | Modal opens centered in `[0, 844 px]`. |
| 2 | iOS Safari shrinks and pans `visualViewport` to `height: 460 px`, `offsetTop: 220 px`. | `:root` updates `--ps-app-top: 220px` and `--ps-app-height: 460px`. |
| 3 | **`.ps-share-overlay` tracks `top: var(--ps-app-top)` and `height: var(--ps-app-height)` (changed).** | Overlay spans `y = 220..680 px`; modal clamps to `max-height: 100%`; head stays inside `[220, 680 px]`. |

## (f) What the fix does not cover

- **Other non-share overlays.** `ModalLayer`, `AdminAddPackageDialog`, and `BudgetSheet` do not use `.ps-share-overlay`. For example, `AdminAddPackageDialog` still mounts inside `AdminConsolePanel`.
- **Keyboard Escape inside Manage session.** No new Escape keybinding is added to Manage session. On phones, `MobileWorkspace` still closes the slide-over on Escape. Before this fix, closing the slide-over hid the inline dialog (`visibility: hidden; inert`) while leaving `manageOpen` true. Now the portalled dialog stays visible and usable over the closed drawer.
- **Browser chrome auto-hide animations.** Transient Safari scroll animations while dragging the address bar remain controlled by iOS Safari.

## (g) Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Remove `overflow: hidden` from `.ps-workspace` and `.ps-mobile-workspace` | Breaks pane clipping, native two-axis session scrolling, and slide-over off-screen hiding. |
| Keep `.ps-share-overlay` inside `SessionPane` and change only CSS `height` | Does not escape `.ps-mobile-session-slideover` (`z-index: 31`) or WebKit Bug 160953 clipping. |
| Portal to `document.body` without raising `z-index` above `10050` | Breaks Master of Agents (`moa.spec.mjs`), where `<SessionPane>` opens Manage session above `.ps-moa-backdrop` (`z-index: 10050`). |
| Move Manage session state out of `SessionPane` into `ModalLayer` | Duplicates session-scoped sharing state and adds surface churn with no extra benefit over `createPortal`. |

## (h) Compatibility and risks

- **No breaking changes.** No SDK export, API route, MCP tool, event payload, CLI flag, CSS class name, or stored state changes.
- **React event propagation preserved.** `createPortal(overlay, document.body)` keeps React context and synthetic event bubbling intact. Clicking the modal stops propagation at `.ps-share-modal`; clicking the backdrop calls `onClose`.
- **MoA layering preserved.** `.ps-share-overlay` moves from `z-index: 1000` to `10100`, above `.ps-moa-backdrop` (`10050`) and below `.ps-icon-tooltip` (`100000`).
- **Other body-mounted `:root` consumers.** Mirroring `--ps-app-height` and `--ps-app-top` onto `:root` also activates existing `var(--ps-app-height)` rules on `.ps-moa-dialog` (`moa.css`) and `.ps-session-search-overlay` inside MoA. Both `mobile-feedback.spec.mjs` and `mobile-session-search-controls.spec.mjs` pass on Chromium with this mirror.
- **MoA dialog font inheritance.** In MoA, Manage session now mounts on `document.body` instead of `.ps-moa-workspace`. It uses standard body line-height and share-modal input styling, matching the non-MoA Manage dialog.
- **Existing tests untouched.** No existing test file or helper (`dialog-reach.mjs`) is modified.

## (i) Rules relaxed for this change

None.

## What this adds

None. No new field, value, flag, export, event, or stored column is added. The change mirrors two existing CSS variables (`--ps-app-top`, `--ps-app-height`) onto `document.documentElement`, portals `.ps-share-overlay` to `document.body`, and updates its existing CSS rule.

## Source References

| Claim | Repo | File and line | Commit |
|---|---|---|---|
| `SessionLinkModal` renders `.ps-share-overlay` inline | `pilotswarm` | `packages/app/ui/react/src/web-app.js:7381-7405` | `498c7bf06` |
| `SessionModifyModal` renders `.ps-share-overlay` inline | `pilotswarm` | `packages/app/ui/react/src/web-app.js:7980-8145` | `498c7bf06` |
| `MobileWorkspace` wraps `SessionPane` in `.ps-mobile-session-slideover` | `pilotswarm` | `packages/app/ui/react/src/web-app.js:9197-9230` | `498c7bf06` |
| `CanvasShareDialog` portals to `document.body` | `pilotswarm` | `packages/app/ui/react/src/web-app.js:9501-9509` | `498c7bf06` |
| `App.jsx` computes `--ps-app-height` and `--ps-app-top` | `pilotswarm` | `packages/app/web/src/App.jsx:1041-1051` | `498c7bf06` |
| `.ps-workspace` and `.ps-mobile-workspace` clip overflow | `pilotswarm` | `packages/app/web/src/index.css:855-861,1032-1042,10263-10300` | `498c7bf06` |
| `.ps-share-overlay` and `.ps-share-modal` base and phone styles | `pilotswarm` | `packages/app/web/src/index.css:5809-5865` | `498c7bf06` |
| `.ps-moa-backdrop` uses `z-index: 10050` on `document.body` | `pilotswarm` | `packages/app/web/src/moa/moa.css:51` | `498c7bf06` |
| `dialogReach` checks `elementFromPoint` only on `action` | `pilotswarm` | `packages/app/web/test/e2e/dialog-reach.mjs:47-55` | `498c7bf06` |
