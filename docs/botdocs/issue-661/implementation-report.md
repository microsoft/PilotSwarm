# Agent grants without platform tools

Sub-agents and agent steps keep their own artifact tools, also in a tool sandbox. Grants that 0.8.30 saved get the same result. Issue #661, pull request #662.

## Compatibility

There is no migration and no new setting. Saved records stay as they are in the database. See [the design](design-spec.md) for each change that a user can notice.

After a step back to 0.8.30, sub-agents and waiting Workflows of the new version still work. New sub-agents in a sandbox have the old fault again.

## Targeted results

The [targeted checks](test-spec.md) fail on `b3f31aa7f` in 44 of 60 cases. All 60 pass with the change.

On the old code, a re-run never lost the artifact tools. It paused only when the worker had them no more. That pause is gone.

| Gate | Passed | Failed | Skipped |
|---|---|---|---|
| New tests | 60 | 0 | 0 |
| Checks of a pull request on Linux | 8,317 | 0 | 33 |
| PostgreSQL files without a real model, 610 files | 6,251 | 0 | 35 |
| `PS_TEST_PLACE=proc-runtime24`, 472 files | 5,034 | 0 | 62 |

All numbers are from `79ca1324e`. In each of the last two rows, 4 of the passed tests fail as their authors expect.

In both runs, 16 files stopped before their first test, because the run named no model provider. They call no real model. With a provider they pass, and the table has both parts together.

## Review

A second reader read eight pinned commits. Rounds 1 to 5 found places where a saved grant still took effect. One reading place then replaced the filters.

Rounds 6 and 7 found faults in the authority check of this change. Round 8 found nothing to fix.

## Not covered

- The table has no tests with a real model. The pull request has their results.
- The browser tests of the portal. No portal code changed.

## Follow-ups

- A step that requires `decide` is refused at the start, although the step would get the tool. This was so before.
- The two points that the design leaves as they are.

## Changelog entry

Sub-agents keep their own artifact tools. In a tool sandbox, a sub-agent and the step of an agent-started Workflow can save, read and list artifacts.
