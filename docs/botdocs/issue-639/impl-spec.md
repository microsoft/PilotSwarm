# Implement the portal theme and font choices

Use the shared registry for theme selection. Apply the same palette and font before the first render and when profile settings arrive.

## Changes

1. Port Graphite and Clay from `543b001a4` and `681b1f66a`. Keep the two palettes and their CSS together.
2. Register both under Others. Set `DEFAULT_THEME_ID` to `graphiteTheme.id` and remove the SpongeBob module, registration and styles.
3. Resolve saved theme IDs in `profileSettings/apply`. If a partial update omits the theme, keep the current choice.
4. Add `geist` to the font choices and the shared desktop and phone labels. Resolve explicit choices before theme defaults.
5. Apply `applyDocumentTheme` before rendering the portal. Map `data-ps-mono="geist"` to the local font family.
6. Package the four font files and license. Include the license in the browser bundle notices.

## Font source

Use the [official Geist v1.10.0 release](https://github.com/vercel/geist-font/releases/tag/v1.10.0). The archive contains `GeistMono[wght].woff2`, `GeistMono-Italic[wght].woff2` and `OFL.txt`.

For each style, use the Latin and Latin-ext ranges from the matching JetBrains Mono declarations. Preserve the variable weight axis from 100 to 900.

```sh
# FontTools 4.69.1 and Brotli 1.2.1, once per style and range
pyftsubset "$source" --unicodes="$range" --flavor=woff2 \
  --layout-features='*' --name-IDs='*' --name-languages='*' \
  --no-recalc-timestamp --output-file="$destination"
```

Keep the release's SIL Open Font License 1.1 beside the fonts as `GeistMono-OFL.txt`.
