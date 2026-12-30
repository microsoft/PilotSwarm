# Verify the portal theme and font choices

Check the saved profile independently of the first render. Test the built portal so a missing font or license fails the check.

## Targeted checks

Run these commands from the repository root after installing dependencies and building the SDK.

```sh
npm run build:web --workspace=pilotswarm
node --test packages/app/ui/core/test/theme-*.test.mjs \
  packages/app/ui/core/test/{code-colors,code-font,deep-link-intent}.test.mjs \
  packages/app/web/test/{third-party-notices,css-selector-lists,theme-tokens,selection-contrast}.test.mjs
(cd packages/sdk && npx vitest run --config vitest.suite.config.js --project local \
  test/local/{theme-picker-ui,portal-browser-contracts,history-pane-ui}.test.js)
(cd packages/app && npx playwright test --config=web/playwright.config.mjs \
  --workers=3 chat-card-themes.spec.mjs code-font.spec.mjs horizon-dawn-theme.spec.mjs loading-splash.spec.mjs \
  feature-flags.spec.mjs turn-control.spec.mjs \
  --grep 'graphite: filled cards|code-font.spec|horizon-dawn-theme.spec|loading-splash.spec|feature-flags.spec|MoA .default.|hides the idle label')
```

| Case | Expected result |
|---|---|
| Load a new profile | The portal uses Workspace Dark and the system font. |
| Load an obsolete theme and change the font | Workspace Dark survives the save and reload with the selected font. |
| Select a queued message in either new theme | The idle label stays hidden. The read-only input shows Queued until you leave the selection. |
| Open the picker | Others contains Graphite and Clay. Workspace Dark remains available. |
| Open Graphite and Clay | The browser loads both local font subsets for `AŁ`. |
| Expand Graphite cards in chat, Master of Agents and mobile | Card fills differ from the panel by 10 to 50 levels. Labels meet 4.5:1 contrast. |
| Select Geist Mono on desktop or phone | The profile saves `geist`. An explicit choice overrides the theme. |

## Final checks

Run the full local suite on the reviewed commit with `./scripts/run-tests.sh`. Run the portal browser suite with `npm run test:e2e --workspace=pilotswarm`.
