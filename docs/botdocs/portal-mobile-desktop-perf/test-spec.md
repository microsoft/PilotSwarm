# Test specification: mobile and desktop portal responsiveness and UX

Status: Verified on branch `waldemort/portal-mobile-desktop-perf`.

Tests verify selector identity, stale-response races, bundle size, WCAG contrast across 23 themes, and Chromium and WebKit browser behavior.

## Automated unit and bundle commands

Run these commands from the repository root after building dependencies:

```sh
npm run check:privacy
npm run build:web --workspace=pilotswarm
npm run test:ui --workspace=pilotswarm
npm run test:web --workspace=pilotswarm
npm run test:host --workspace=pilotswarm
npm run test:cli --workspace=pilotswarm
npm run test:mcp --workspace=pilotswarm
npm run test:deploy-scripts
```

## Browser end-to-end commands

Run these Playwright suites across Chromium and WebKit:

```sh
(cd packages/app && npx playwright test --config=web/playwright.config.mjs \
  web/test/e2e/mobile-banner-compact.spec.mjs \
  web/test/e2e/turn-control.spec.mjs \
  web/test/e2e/outbox-receipts.spec.mjs \
  web/test/e2e/sent-prompt-reload.spec.mjs \
  web/test/e2e/status-footer.spec.mjs \
  web/test/e2e/moa.spec.mjs \
  web/test/e2e/moa-picker-phone.spec.mjs \
  web/test/e2e/canvas-action-merged.spec.mjs \
  web/test/e2e/chat-card-themes.spec.mjs \
  web/test/e2e/session-list-width.spec.mjs)
```

## New regression coverage matrix

| Suite | Cases added | What fails without this change |
|---|---|---|
| `mobile-desktop-perf-optimizations.test.mjs` | 24 unit tests | 1,500-row `===` identity breaks on 1-row updates; hidden session lists poll all visible details; out-of-order detail reads clobber live `pendingQuestion` or terminal errors; 1,000-call runs re-merge `O(N^2)`; wake reconnect loops during `401`/`4403`; MoA status contrast drops below `4.5:1`; receipt glyphs and `statusSeq` regress |
| `mobile-banner-compact.spec.mjs` | 10 browser E2E scenarios (Chromium + WebKit) | Phone header wraps to two lines or clips the `44px` Settings cog; long names overlap Horizon Dawn stars at `340px`; composer caches stale height across font/scale switches; Option C clips Admin Console bottom by `8px`; `.ps-session-find-controls` and `.ps-session-detail-box` lose their `1px` top borders or float `8px` inside `.ps-session-pane` |
| `turn-control.spec.mjs` | Inline queue, Steer Option B, converted-steer deduplication, Jump to latest, and ephemeral status scenarios | `OutboxStrip` renders outside `.ps-scroll-panel`, converted steers render twice, layout scroll events unpin `followBottom`, or `"Steer accepted"` stays pinned past `3.2 s` |

## Existing browser test line updates

Six existing Playwright files updated selectors after `OutboxStrip` moved into `.ps-scroll-panel` and adopted Steer Option B.

| Test file | Changed lines | Old assertion | New assertion | Reason |
|---|---|---|---|---|
| `canvas-action-merged.spec.mjs` | `97-98` | `.ps-panel-bottom-sticky` with `"queued prompts"` has count `0` | `[data-testid="queued-actions"]` has count `0` and `.ps-panel-bottom-sticky` has no `"follow-up typed note"` | `OutboxStrip` moved out of `.ps-panel-bottom-sticky` and dropped the `"queued prompts"` header |
| `moa.spec.mjs` | `164-165, 175, 180-181, 197-198` | `.ps-panel-bottom-sticky` contains `"queued prompts: N queued"` | `.ps-scroll-panel` `[data-testid="queued-item"]` has count `N` and prompt text | Queued items render inline inside `.ps-scroll-panel` across main chat and Master of Agents |
| `outbox-receipts.spec.mjs` | `73` | `.ps-panel-bottom-sticky` filtered by `"queued prompts"` | `page.getByTestId("queued-actions")` | Locates the inline outbox container by its stable test ID |
| `sent-prompt-reload.spec.mjs` | `75` | `.ps-panel-bottom-sticky` filtered by `"queued prompts"` | `page.getByTestId("queued-actions")` | Locates the inline outbox container by its stable test ID |
| `status-footer.spec.mjs` | `74-75, 79` | `footer` (`.ps-panel-bottom-sticky`) contains `'Preserve this queued prompt'` | `.ps-scroll-panel` contains `'Preserve this queued prompt'` and `footer` does not | `.ps-panel-bottom-sticky` is reserved for LLM status while queued prompts stay inline |
| `turn-control.spec.mjs` | `781-784` | Steering row contains `"↪"`, `"steering"`, and `"queued prompts: 2 steering"` | Steering bubble contains `"✓"`, `.ps-control-kind` `"steer"`, `0` `.ps-queued-item-phase` labels, and `2` `[data-phase="steering"]` items | Matches Steer Option B user bubble and header-free inline outbox |

## Source references

| File | Coverage scope |
|---|---|
| `packages/app/ui/core/test/mobile-desktop-perf-optimizations.test.mjs:1` | Selector identity, controller races, contrast math, receipts, and `statusSeq` |
| `packages/app/web/test/e2e/mobile-banner-compact.spec.mjs:1` | Compact phone banner, composer resize, Option C flush splits, and session-pane borders |
| `packages/app/web/test/e2e/turn-control.spec.mjs:1` | Inline queue/steer bubbles, Steer Option B, deduplication, and Jump to latest |
| `packages/app/web/test/bundle-laziness.test.mjs:1` | Startup eager JavaScript budget (`<= 1,850,000` bytes) and lazy chunk boundaries |
