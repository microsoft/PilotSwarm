# Portal appearance: Graphite, Clay and Geist Mono

Workspace Dark remains the default. Graphite and Clay are optional themes that use Geist Mono unless the person selects another font.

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
| Start | The workspace opens in Workspace Dark | The workspace opens in Workspace Dark |
| Apply the profile | The reducer accepts an ID with no theme | **The reducer selects Workspace Dark** |
| Select Geist Mono | The next save can repeat the retired ID | The profile saves `workspace-dark` and `geist` |
| Reload | The saved ID still has no theme | Workspace Dark uses Geist Mono |

Initial state already checks the registry. Profile loading previously checked only for a nonempty string. Both paths now use the same default for unknown IDs.

## What this adds

The picker adds `graphite` and `clay` under Others. Appearance adds `geist` to the existing `codeFont` setting. Both themes hide the idle “You” label but show Answer, Queued, Pending and Cancelling.

| Saved theme | Font choice | Result |
|---|---|---|
| None or unknown | Theme default | Workspace Dark with its system stack |
| Graphite or Clay | Theme default | Geist Mono |
| Clay | JetBrains Mono | Clay with JetBrains Mono |
| Horizon Dawn | Theme default | Horizon Dawn with JetBrains Mono |

## Compatibility and alternatives

Changing the registry alone would leave stale profile IDs in memory. Replacing every profile would discard valid choices. No migration, new profile field or external font service is needed.

Hiding every composer label would remove the mode indicator for a read-only queued message. Only the idle label has the `is-default` class.

## Rules relaxed for this change

The issue requires updated theme and font expectations. The tests keep the original Workspace Dark default.

| File | Change |
|---|---|
| `theme-picker-ui.test.js` | Check the two new themes under Others and retain the default selection. |
| `deep-link-intent.test.mjs` | Use registered `github-dark` instead of unknown `dark` to prove that the saved choice applies. |
| `code-font.test.mjs` | Expect four choices and two Geist defaults rather than three choices and one bundled default. |
| `code-font.spec.mjs` | Exercise Geist in both controls alongside existing font choices. |
| `turn-control.spec.mjs` | Check the idle and queued labels in both new themes. |
| `third-party-notices.test.mjs` | Include Geist Mono in the licensed asset list. |

## Source references

| PilotSwarm commit | Behavior | Source |
|---|---|---|
| `f46e801` | Initial state and legacy portal | `packages/app/ui/core/src/state.js:540`, `packages/app/web/public/app.js:168` |
| `f46e801` | Default theme | `packages/app/ui/core/src/themes/index.js:68` |
| `c47a7371f` | Profile and font selection | `packages/app/ui/core/src/reducer.js:1768`, `packages/app/ui/core/src/code-font.js:20` |
