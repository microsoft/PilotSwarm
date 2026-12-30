# Portal appearance changes

Workspace Dark remains the default for new profiles and retired theme IDs. Clay and Graphite use bundled Geist Mono. Valid saved choices take precedence.

## Compatibility

The theme modules match `681b1f66a`. The only styling difference is that each theme hides the idle composer label instead of every mode. See [the design](design-spec.md) for the changed test expectations.

## Targeted results

The reference used the system font for both new themes. It also hid the Queued label when the selected message made the composer read-only.

The [targeted checks](test-spec.md) cover both font subsets, desktop and phone choices, profile recovery, the picker and the composer.

## Changelog entry

Graphite and Clay join the picker. Appearance adds Geist Mono. Profiles using the retired SpongeBob theme fall back to Workspace Dark.
