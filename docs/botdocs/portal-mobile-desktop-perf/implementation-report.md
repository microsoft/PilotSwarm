# Implementation report: mobile and desktop portal responsiveness and UX

Status: Complete on branch `waldemort/portal-mobile-desktop-perf` from base `4fbf9d9b8f85e1223891e15e3de8498473216218`.

Responsiveness optimizations, inline queue and steer bubbles, Clay **Kiln Espresso and Sand**, Jump to latest, ephemeral notices, and session-pane delimiters are complete. Startup JavaScript stays `9,950` bytes under the `1,850,000`-byte cap, and zero database or orchestration migrations are required.

## Summary of delivered changes

| Area | Delivered behavior |
|---|---|
| Selector, transcript, and network efficiency | Stabilized `selectSessionRows` across 1,500 sessions, memoized `chatCallGroup` runs, gated hidden detail polling, paused hidden MoA subscriptions, and hardened wake WS reconnects |
| Inline queue, Steer Option B, and scroll stability | Moved `OutboxStrip` into `.ps-scroll-panel` with `○` -> `✓` -> `✓✓` receipts, `steer` user bubbles, deduplication, `Jump to latest` (`↓`), and upward-delta `followBottom` guards |
| Mobile ergonomics and Clay / Option C polish | Compacted `<= 600px` headers, auto-dismissed routine mobile status notices after `3.2 s`, shipped Kiln Espresso Clay, and added flush `1px`-delimited session-pane bottom trays |
| Startup bundle headroom | Lazy-split `AdminModelProvidersSection`, `AdminPackageWorkspacePane`, `BudgetSheet`, `SheetField`, and `NativeTaskCard` (`1,840,050` eager raw bytes) |

## Verification results

| Check | Result |
|---|---|
| Repository privacy check (`npm run check:privacy`) | `0` findings across tracked files |
| `packages/app` UI core unit suite (`npm run test:ui --workspace=pilotswarm`) | `2,378` passed, `0` failed |
| `packages/app` web unit and bundle suite (`npm run test:web --workspace=pilotswarm`) | `412` passed, `22` skipped (same as `main`), `0` failed; eager JS `1,840,050` B |
| `packages/app` host, CLI, MCP, and deploy-script suites | All passed, `0` failed |
| Targeted Playwright E2E suites (Chromium) | `turn-control`, `mobile-banner-compact`, `session-list-width`, `moa`, `moa-picker-phone`, `outbox-receipts`, `sent-prompt-reload`, `status-footer`, `canvas-action-merged`, `chat-card-themes`, and `workflow-tab` detail checks all passed |
| Targeted Playwright E2E suites (WebKit, desktop and iPhone viewports) | `mobile-banner-compact`, `session-list-width`, `moa-picker-phone`, and `turn-control` mobile/steer checks passed |
| Deployed container and live browser verification | Immutable portal image rolled out and verified on desktop and phone viewports with a live model turn |

## Cross-family adversarial review summary

Independent reviewers from model families distinct from the authoring model audited the branch across initial performance, theme, holistic concurrency, UX-swarm, and final inline-outbox/delimiter stages.

| Stage | Reviewer model family | Key findings caught and resolved |
|---|---|---|
| Performance and mobile viewport rounds | Anthropic Claude Opus 5.6 | Restored `loadSession` catch-up, fixed wrapped-draft backspace shrink, bounded hidden `pendingQuestion` hydration to 400 rows, and paused WS reconnects on `401`/`4403` |
| Holistic concurrency and Dawn banner rounds | OpenAI GPT-6.3 Astra | Retired answered questions on equal-version reads, guarded stale detail merges, preserved `forceRefresh` across `4401` renewals, and remeasured fixed-width composers |
| Live-browser UX swarm and Option C rounds | Anthropic Claude Sonnet 5.6 + GPT-6.3 Astra + Claude Opus 5.6 | Fixed `8px` Settings clip, raised splitters above `3.0:1`, enforced `>= 4.5:1` MoA/Zen status contrast across 23 themes, and fixed Clay input borders |
| Post-swarm inline-outbox, Steer Option B, and delimiter pass | Anthropic Claude Opus 5.6 | Preserved `--ps-list-tail` bottom padding, fixed keyboard Enter/Space on inline Steer/Cancel, accumulated sub-pixel upward scroll unpins, serialized inline steers, and expanded sticky error notices |

## Compatibility with concurrent 0.8.31 changes

- `OutboxStrip` preserves `pending` `phaseLabel` (`"waiting for sign-in"`) for sign-in renewal flows and renders `[data-testid="queued-notice"]` plus `[data-testid="dismiss-undelivered"]` for permanently refused prompts.
- Lazy-splitting `AdminModelProvidersSection` frees ~`10 KB` below the `1,850,000`-byte startup JavaScript budget so sibling `0.8.31` branches merge cleanly under the cap.
