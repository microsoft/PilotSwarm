# Portal UX and Live-Data Performance: Live Browser UX Verification

Status: **IMPLEMENTED** (2026-11-29 PST).

Four independent browser UX testers (`2` Gemini 4 Neon + `2` GPT-5.6 Terra) exercised a live AKS deployment of `docs/proposals/portal-ux-and-live-data-perf.md` using real Chromium browsers. All lazy chunks, Brotli responses, live turns, Canvas frames, Workflows, Budget views, Admin screens, and Diagnostics sub-tabs passed with zero `pageerror` exceptions. Across `130+` screenshots, the swarm also cataloged `6` pre-existing UX polish items in untouched upstream components.

---

## 1. Swarm Execution Matrix & Corroborated Pass Summary

Each leaf tester drove headless Playwright Chromium against the live AKS portal across desktop (`1920x1080`, `1440x900`), compact (`900x800`), and phone (`390x844`, `844x390`) viewports. Parent corroboration verified screenshots, network headers, and full teardown of temporary test sessions.

| Tester | Model | Assigned Surface | Viewports | `pageerror` | HTTP `5xx` | Brotli (`br`) | Verdict |
|---|---|---|---|---:|---:|---|---|
| **Tester 1** | `ghcp-u1:gemini-4-neon` | Workflows, DAG SVG, Replay Log, YAML Editor, Variables, Workflow Dialogs | `1920x1080`, `1440x900`, `390x844` | `0` | `0` | `5/5` workflow chunks | **Pass** |
| **Tester 2 + Parent** | `azure-openai:gpt-5.6-terra` | Canvas Slot `1`, Fullscreen, Zen, Seams, CSV/Files, Session Dialogs | `1920x1080`, `1440x900`, `390x844`, `844x390` | `0` | `0` | Core + MoA + Canvas | **Pass** |
| **Tester 3** | `ghcp-u1:gemini-4-neon` | Diagnostics Column + All `6` Inspector Sub-Tabs + `Activity` | `1920x1080`, `1440x900`, `390x844` | `0` | `0` | `10/10` portal assets | **Pass** |
| **Tester 4 + Parent** | `azure-openai:gpt-5.6-terra` | Budget Screen, `8` Admin Screens, Feature Flags, MOTD, Themes, Authz | `1920x1080`, `1440x900`, `900x800`, `390x844` | `0` | `0` | Lazy Admin + MOTD | **Pass** |

> **Scope note:** Browser runners connected to `svc/pilotswarm-portal:3001` over `kubectl port-forward` while a private VPN relay was verified separately. Public DNS and public TLS edge behavior were outside the scope of this private cluster run.

---

## 2. Verified Surfaces by Area

### 2.1 Workflows, DAG Graph, Replay Scrubber & Workflow Dialogs

Tester 1 verified both seeded showcase workflows (`5` child runs) and live mutating workflows created by `azure-openai:gpt-5.6-terra`.

| Capability | Observed Result |
|---|---|
| Lazy chunk split & Brotli | Initial chat load fetched `0` workflow chunks; opening a Workflow loaded `workflow-tab` and `workflow-flow` with `content-encoding: br` and `0` error boundaries. |
| DAG layout & zoom | `demo-5` rendered `29` step nodes, `2` parallel groups, and `41` edges with `0` node overlaps; `Zoom in`, `Zoom out`, and `Fit` updated transforms cleanly. |
| Step details & Replay | Selecting nodes opened `Node` details with syntax-highlighted JSON; `Step back`, `Step on`, `Play`, and `Latest` scrubbed visit history live. |
| Resizable Step log | Scroll frames stayed at `<= 17 ms`; splitter clamped graph to `150 px` and bottom panel to `129 px`, and double-click reset to `280 px`. |
| Draft YAML & `Compare` | Draft workflow rendered editable `<textarea class="is-painted">` with aligned `27`-line `.ps-workflow-yaml-gutter` and side-by-side `Compare` view. |
| Live `Variables` & Dialogs | Live `set_vars` incremented `revision 1 -> revision 2`; `Start…`, `Pause`, `Stop…`, `Terminate`, and `Delete…` modals enforced `role="dialog"`, `Escape` close, and focus return. |

### 2.2 Canvas, Files Reader & Session Dialog Boxes

Tester 2 and parent corroboration verified Canvas frames, splitter mechanics, CSV artifact previews, and session modals.

| Surface / Dialog | Observed Result |
|---|---|
| Showcase Canvas Slot `1` | Rendered `4` KPI cards inside the sandboxed `iframe` with `0` revision errors across `1920x1080`, `1440x900`, `390x844`, and `844x390`. |
| Fullscreen, Zen & Seams | `Escape` stepped Fullscreen back to column mode before closing; Zen mode hid the sidebar cleanly; seam keyboard arrows (`24 px`), drag, and double-click reset passed. |
| `Files` & CSV table preview | Opening `Diagnostics -> Files` listed `canvas.html` and `phase3-benchmarks.csv`; clicking the CSV opened `.ps-csv-table` with `0` `.ps-csv-status` footers. |
| Session Modals & `Escape` | `New Session`, `Filter Sessions`, `Move Session to Group`, and `Terminate / Delete` modals all opened cleanly and dismissed `.ps-modal-backdrop` on `Escape`. |
| `Manage session` Modal | Opened `General` / `Access` tabs (`Rename`, `Switch Model`, `Sharing`) and closed cleanly via `✕` or backdrop click. |
| `MOTD` Announcement Dialog | Rendered sanitized `<strong>` and `<em>` Markdown via `MotdSplash` and intentionally held focus until the user clicked `Got it`. |

### 2.3 Debugging / Diagnostics Screen & All Sub-Tabs

Tester 3 enumerated every button in `.ps-tab-row` and exercised all `6` Inspector sub-tabs plus `Activity` (`51` screenshots). Tests covered `110+` seeded turns, workflows, and a live `gpt-5.6-terra` tool-calling turn.

| Sub-Tab | Desktop (`1440x900` / `1920x1080`) | Phone (`390x844`) | Live Verification Details |
|---|---|---|---|
| **1. `Sequence`** | Pass | Pass | Rendered `v1.0.86 · h62 · 24 KB · q0 · kv2` stats box, live turn arrows (`>>`, `turn 0 done`), and token/duration dividers. |
| **2. `Logs`** | Pass | Pass | Streamed live K8s worker pod logs (`Tail` / `Stop tailing`) with database URLs redacted; `Filter` modal opened and closed on `Escape`. |
| **3. `Node Map`** | Pass | Pass | Admin persona listed ready and draining workers; clicking a row opened worker details in the bottom pane. |
| **4. `Duroxide Event History`** | Pass | Pass | Rendered `40`–`164` wrapped replay events with `0 px` horizontal overflow; `Export as artifact` (`⇩`) saved `execution-history-*.json` immediately. |
| **5. `Files`** | Pass | Pass | Listed session-tree artifacts (`canvas.html`, `phase3-benchmarks.csv`, exported history JSON) and opened detached CSV/JSON previews. |
| **6. `Stats` (`Session`/`Fleet`/`Users`)** | Pass | Pass | Live session showed `53.2K` input tokens, `151` output tokens, `49.5%` cache hit, and `0` `NaN`/`undefined` values; admin persona rendered `Fleet` and `Users` tables. |
| **7. `Activity`** | Pass (bottom split pane) | Pass (`7th` tab in `.ps-tab-row`) | Streamed live `model_call_started` / `hook` / `turn completed` events while `<LiveActivityStickyStrip>` and `<AnimatedTitleRight>` animated in leaf nodes. |

### 2.4 Budget Screen, Admin Console & Themes

Tester 4 and parent corroboration verified Budget, all `8` Admin Console screens, lazy admin chunks, and theme geometry.

| Screen / Feature | Observed Result |
|---|---|
| `Budget` (active & fresh users) | Rendered `415.0K / ∞` and `0 / ∞` across `1920x1080`, `1440x900`, and `390x844` with `0` `NaN` values and `0 px` overflow. |
| `Admin Console` (`8` pages) | Verified `Appearance`, `Model Providers`, `My Providers`, `Shared Providers`, `Feature Flags`, `Packages`, `Message of the Day`, and `Workers`. |
| `Packages` Find & `Feature Flags` | Typing in `Packages` Find filtered in-browser with `0` network requests; `Base Agent V2`, `Native Copilot tasks`, and `Steer running turns` rendered checked and disabled. |
| `MOTD` Publish -> Verify -> Delete | Published `**UX Test** _bold_` as admin, verified sanitized HTML splash as standard user, deleted as admin, and confirmed removal. |
| Compact Admin & Themes | At `900x800`, browser `Back`/`Forward` navigated Admin pages; `Horizon Dawn` (`94 px` header), `Hearth`, `Windows 95`, and `390x844` `Apply Theme` (`44 px` target) passed. |

---

## 3. Pre-Existing Upstream UX Backlog Noted During Testing

None of the items below were introduced by this PR, and none caused crashes or `5xx` errors. They are recorded here as follow-up backlog items.

| ID | Severity | Component | Measured Symptom & Root Cause |
|---|---|---|---|
| **UX-1** | **High** | `ensureFleetStats` | Non-admin users opening `Diagnostics -> Stats` fire `6` admin-only `/api/v1/management/*` requests (`403 Forbidden`) because `fetchedAt` stays `null` on error and `isAdmin()` is not checked. |
| **UX-2** | **High** | `diagnosticsActive` | Clicking `Show diagnostics` while `canvasZen` is active marks the toolbar button active (`Hide diagnostics`) without exiting Zen or rendering the Diagnostics column. |
| **UX-3** | **Medium** | `portalSessionColumnAdjust` & Mobile DAG | A negative `portalSessionColumnAdjust` (`-240 px`) saved at `1920 px` lacks a floor clamp on `1440 px` windows; initial `390x844` workflow paint renders `.ps-workflow-edge-label` unscaled until first tap. |
| **UX-4** | **Medium** | `Node Map` & `Sequence` (`320 px`) | `Node Map` unwrapped rows clip horizontally at `320 px` and show internal `skipped: not admin` debug text; `Sequence` left-truncates the middle header to `"orker"`. |
| **UX-5** | **Low** | `SessionModifyModal` | Auto-focusing the `NAME` `<input>` causes `useKeyboardShortcuts` (`!editable`) to ignore `Escape` until focus leaves the text input or the user clicks `✕`. |
| **UX-6** | **Low** | Workflow native `<select>` & `New session` | Workflow Definition/Run `<select>` elements and Variables inputs lack explicit `aria-label` attributes, and the multi-step `New session` `.ps-modal` omits `role="dialog"`. |

---

## 4. Source References

| Code Anchor | Repository Path | Lines |
|---|---|---|
| Architecture proposal | `docs/proposals/portal-ux-and-live-data-perf.md` | `1-238` |
| Benchmarks & verification report | `docs/proposals/portal-ux-and-live-data-perf/benchmarks-and-report.md` | `1-145` |
| Non-admin `Stats` `403` poll path (`UX-1`) | `packages/app/ui/core/src/controller.js` | `4028-4064` |
| Zen + Diagnostics visibility guard (`UX-2`) | `packages/app/ui/react/src/web-app.js` | `18792-18798` |
| Intentional MOTD `Escape` prevention | `packages/app/ui/react/src/motd.js` | `79-85` |
