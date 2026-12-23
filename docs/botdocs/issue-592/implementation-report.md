# Implementation report: tool fields and complete paging in `read_agent_events` (issue \#592)

## Open point: no independent review has run

**No independent reviewer has checked this change.** The review step failed before it gave a verdict or any finding. A person must review the code before merge.

The error of the review step, without its internal IDs:

```text
execution_failed: ... Failed after 3 attempts: Execution failed: You have exceeded your monthly quota
```

A reviewer should look first at two points:

1. A page over 64 KB now returns its newest events, not its oldest. The issue proposes this change of behavior.
2. The rule for `prevCursor` has two cases. It uses the oldest event returned when events were dropped for size, and the oldest event read otherwise.

## What changed and why

| Area | Change | Reason |
|---|---|---|
| `packages/sdk/src/inspect-tools.ts` | A shortened tool start or completion carries `toolCall`: every stored field except `result`. A field over 2,048 characters is named in `omittedFields`. | The cut at 4,096 characters removed these fields when a result was long. |
| `packages/sdk/src/inspect-tools.ts` | A page over 64 KB keeps the newest events that fit. `prevCursor` is then the oldest event returned. | The newest events were dropped, and no later page returned them. |
| `docs/proposals/read-agent-events-tool.md` | Describes `toolCall`, the page rule and the cursor rule. | The document described the old behavior. |
| Two new test files | Five unit tests and three tests through a real PostgreSQL event store. | They cover each point of the issue's "Done when" list. |

The fix is generic. It returns every stored field of a shortened tool record by default, including fields that are added later. It leaves out only `result` and any other field over 2,048 characters, because no concrete use case needs those oversized values today.

The repro of the design spec was run before and after the fix, with 20 long completions in PostgreSQL:

| | Before | After |
|---|---|---|
| Completions returned by all pages | 15 of 20 | 20 of 20, each one once |
| Fields on a shortened completion, outside the cut text | None | All stored fields except `result` |

## Deviations from the specs

The first version returned only the tool name, call ID, session ID and success value, as the issue proposed. @andrewkcchung then asked for every other field of reasonable size, without the result. The specs describe the final version. The third PostgreSQL test first compared call IDs, so it failed before the fix only because `toolCall` was missing. It now compares `seq` values with the stored rows. Before the fix it fails because 16 of 40 completions are never returned.

## Tests

All commands ran on a Linux dev pod with Node 24.22.1 and a disposable PostgreSQL 16. The ambient `PG*` and `AZURE_*` variables were unset. The branch already contained the latest `origin/main`, `d96843fa8`, so the merge changed nothing.

| Command | Result |
|---|---|
| `npm run build --workspace=packages/sdk` | Passed |
| `npm run lint` | Passed |
| `cd packages/sdk && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/read-agent-events-tool-call.test.js` | 3 passed, 0 failed |
| `cd packages/sdk && node --test test/unit/read-agent-events-tool-call.test.mjs` | 5 passed, 0 failed |
| `cd packages/sdk && node --test test/unit/inspect-viewer-spine.test.mjs test/unit/manager-tool-gating.test.mjs test/unit/context-health-gating.test.mjs test/unit/reserved-tool-names.test.mjs test/unit/provider-test-plan.test.mjs` | 36 passed, 0 failed |
| `node scripts/check-repository-privacy.mjs` | 0 findings |

Before the fix, 6 of the 8 new tests failed for the expected reason. The other two guard behavior that must not change, so they pass before and after.

Not run:

| Test | Reason |
|---|---|
| `test/local/inspect-tools.test.js` | It covers this tool with real child sessions, and needs a model credential. |
| Full suite and HorizonDB | Outside the targeted scope of this task. The new PostgreSQL test file also joins the HorizonDB pass automatically. |

## Review rounds

| Round | Outcome | Findings | What was done |
|---|---|---|---|
| 1 | The review step failed: the reviewer's model quota was exceeded. | None were produced | Published with this point open. |

## Compatibility

No existing test was edited or deleted. These commands show only added test files:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test
```

No existing field, argument, tool name, export or limit was removed or renamed. There is no migration, flag or new orchestration version.

Two things look different to a caller:

- A shortened tool start or completion has one more field, `toolCall`.
- A page over 64 KB holds the newest events instead of the oldest, and `prevCursor` matches. Pages that fit in 64 KB are the same as before.

Rules relaxed for this change: none.

## Changelog entry

```markdown
### read_agent_events keeps the fields of long tool records and pages without gaps

A tool start or completion over 4,096 characters lost its tool name, call ID and
success value when `read_agent_events` shortened it. A shortened record now also
carries `toolCall` with every stored field except `result`. A field over 2,048
characters is named in `toolCall.omittedFields`. A page over 64 KB now keeps
its newest events, and `prevCursor` is the oldest event returned, so following
`prevCursor` returns each matching event exactly once. Before, the newest events
of such a page were never returned.
```

## Follow-ups

- Get an independent review of this change before merge.
- Run `test/local/inspect-tools.test.js` in an environment that has a model credential.
- Add a tool that reads one full event if a concrete use case for `result` or another oversized field appears.
- `read_execution_history` still cuts each record at 4,096 characters. The issue does not ask for a change there.
