# Portal appearance changes

Workspace Dark remains the default for new profiles and retired theme IDs. Clay and Graphite use bundled Geist Mono. Valid saved choices take precedence.

## Compatibility

The theme modules match `681b1f66a`. Both themes hide only the idle composer label. Graphite uses `#171717` instead of `#1b1b1b` for activity and tool cards. See [the design](design-spec.md) for the changed test expectations.

## Targeted results

The reference used the system font for both new themes. It also hid the Queued label when the selected message made the composer read-only.

The [targeted checks](test-spec.md) cover both font subsets, desktop and phone choices, profile recovery, the picker and the composer.

The original Graphite card fill differed from the panel by six levels per channel. The updated fill differs by ten, the minimum for the existing card visibility test.

## Changelog entry

Graphite and Clay join the picker. Appearance adds Geist Mono. Profiles using the retired SpongeBob theme fall back to Workspace Dark.
