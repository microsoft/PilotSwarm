# Portal appearance changes

Graphite is the default for new profiles and retired theme IDs. Clay and Graphite use bundled Geist Mono. Workspace Dark remains available and valid saved choices take precedence.

## Compatibility

The theme modules and both CSS sections match `681b1f66a`. The existing profile keys keep their meanings. See [the design](design-spec.md) for the changed test expectations.

## Targeted results

Before the fix, the loading screen had no theme ID. The profile could restore `spongebob`, and Clay selected the system font.

The [targeted checks](test-spec.md) on `c47a7371f` covered the following cases.

| Checks | Passed | Failed |
|---|---:|---:|
| Theme, font, profile, CSS and license tests | 109 | 0 |
| Picker, history and portal contracts | 36 | 0 |
| Chromium including code font and Horizon Dawn | 63 | 0 |

The history test originally expected yellow text in the default theme. It now checks the Graphite colors and verifies that Workspace Dark keeps its original colors.

## Changelog entry

Graphite replaces Workspace Dark as the default. Appearance adds Geist Mono. Clay joins the picker, and profiles using the retired SpongeBob theme fall back to Graphite.
