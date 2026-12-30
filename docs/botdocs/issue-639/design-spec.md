# Portal appearance: Graphite, Clay and Geist Mono

Graphite replaces Workspace Dark as the default. The portal keeps valid saved choices, including Workspace Dark. Graphite and Clay use Geist Mono unless the person selects another font.

## Background

The theme picker and the portal share a theme registry. A profile can arrive after the portal starts.

| Setting | Meaning |
|---|---|
| `themeId` | The selected theme in the registry |
| `codeFont` | A profile override, or `theme` to follow the theme |
| `--ps-mono` | The font stack for code and much of the portal |

## Example

Open a profile that saved `spongebob` before the theme retired. Then change only the font.

| Step | Removing the theme alone | With this change |
|---|---|---|
| Start | The workspace waits for the profile with the previous default | Graphite paints before the profile arrives |
| Apply the profile | The reducer accepts an ID with no theme | **The reducer selects Graphite** |
| Select System | The next save can repeat the retired ID | The profile saves `graphite` and `system` |
| Reload | The saved ID still has no theme | Graphite uses the system font |

Initial state already checks the registry. Profile loading previously checked only for a nonempty string. Both paths now use the same default for unknown IDs.

## What this adds

The picker adds `graphite` and `clay` under Others. Appearance adds `geist` to the existing `codeFont` setting. The React entry point exports `applyDocumentTheme` so startup and profile updates share one implementation.

| Saved theme | Font choice | Result |
|---|---|---|
| None or unknown | Theme default | Graphite with Geist Mono |
| Clay | JetBrains Mono | Clay with JetBrains Mono |
| Workspace Dark | Theme default | Workspace Dark with its system stack |
| Horizon Dawn | Theme default | Horizon Dawn with JetBrains Mono |

## Compatibility and alternatives

Changing the registry alone would leave stale profile IDs in memory. Replacing every profile would discard valid choices. No migration, new profile field or external font service is needed.

The portal uses Graphite until the profile loads. A saved light theme can therefore replace a dark loading screen.

## Rules relaxed for this change

The issue and its default-theme requirement call for these changes to existing expectations. The tests keep explicit Workspace Dark coverage.

| File | Change |
|---|---|
| `theme-picker-ui.test.js` | Expect Graphite for new and retired IDs. Keep Workspace Dark in the picker. |
| `history-pane-ui.test.js` | Check Graphite's neutral colors and keep the yellow assertions for Workspace Dark. |
| `deep-link-intent.test.mjs` | Use registered `github-dark` instead of unknown `dark` to prove that the saved choice applies. |
| `code-font.test.mjs` | Expect four choices and two Geist defaults rather than three choices and one bundled default. |
| `code-font.spec.mjs` | Exercise Geist in both controls alongside existing font choices. |
| `turn-control.spec.mjs`, `feature-flags.spec.mjs` | Stop forcing Workspace Dark in default cases. |
| `third-party-notices.test.mjs` | Include Geist Mono in the licensed asset list. |

## Source references

| PilotSwarm commit | Behavior | Source |
|---|---|---|
| `f46e801` | Initial state and legacy portal | `packages/app/ui/core/src/state.js:540`, `packages/app/web/public/app.js:168` |
| `c47a7371f` | Default and profile selection | `packages/app/ui/core/src/themes/index.js:70`, `packages/app/ui/core/src/reducer.js:1768` |
| `c47a7371f` | First paint and font selection | `packages/app/web/src/main.jsx:9`, `packages/app/ui/core/src/code-font.js:20` |
