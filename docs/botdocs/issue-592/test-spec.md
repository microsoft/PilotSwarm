# Test spec: `toolCall` and complete paging in `read_agent_events` (issue \#592)

All commands run on a Linux dev box with Node 24 and a disposable PostgreSQL 16. Before each run, unset the ambient `PG*` and `AZURE_*` variables. The `.env` file in the repository root holds only `DATABASE_URL` of the disposable database. No test calls a model.

The tests import `packages/sdk/dist`, so build first:

```bash
npm run build --workspace=packages/sdk
```

## What the tests must prove

The rule is generic, so the tests check the rule and not only today's fields. Test 6 stores a field name that no code knows, `aFieldAddedLater`, and expects it back. It also checks both sides of the size limit. The oversized values that are left out have no concrete use case today, so the tests check only that they are named.

## New tests through the real event store

File: `packages/sdk/test/local/read-agent-events-tool-call.test.js`. Each test writes events with `recordEvents`, so PostgreSQL stores them as JSONB. It then calls the tool as the parent session.

| # | Test | Fails before the fix because |
|---|---|---|
| 1 | Shortened completions return every stored field except `result`, for `success` `true` and `false`. A long `arguments` is named in `omittedFields`. The result text holds look-alike fields with other values, and they are ignored. A `native.` completion works the same way. | `toolCall` is missing. |
| 2 | Shortened starts return the exact stored tool name and call ID, name the long `arguments`, and have no `success` field. | `toolCall` is missing. |
| 3 | A parent follows `prevCursor` through 40 long completions mixed with 40 other events. It gets each stored completion exactly once, newest page first. | The newest completions of each page are never returned. |

```bash
cd packages/sdk && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run \
  test/local/read-agent-events-tool-call.test.js
```

## New unit tests

File: `packages/sdk/test/unit/read-agent-events-tool-call.test.mjs`. A fake catalog holds the events in memory.

| # | Test | Fails before the fix because |
|---|---|---|
| 4 | A shortened completion with no stored name, ID, session or success value gives `null` for each. The cut text holds look-alike fields as real JSON keys, and they are ignored. | `toolCall` is missing. |
| 5 | A call ID of 70,000 characters is `null` and named in `omittedFields`. | `toolCall` is missing. |
| 6 | Every other stored field up to 2,048 characters is returned whole, with its type: booleans, `null`, arrays, objects and unknown fields. A field of 2,049 characters is named in `omittedFields`. `result` is never copied. | `toolCall` is missing. |
| 7 | A page over 64 KB keeps the newest events in ascending order, and `prevCursor` is the oldest one returned. | The page keeps the oldest events. |
| 8 | `toolCall` counts toward the 64 KB limit. An event over the limit is returned alone, and the next page follows it. | The first page holds the oldest events. |
| 9 | A full page with no matching event still moves the cursor to the oldest event read. | It passes before the fix. It guards the rule that the fix must keep. |
| 10 | Tool events that are not shortened, and other shortened events, are returned exactly as before. | It passes before the fix. It guards against an unwanted change. |

```bash
cd packages/sdk && node --test test/unit/read-agent-events-tool-call.test.mjs
```

## Existing tests that cover the touched code

| File | Covers |
|---|---|
| `test/unit/inspect-viewer-spine.test.mjs` | Access rules of every inspect tool. |
| `test/unit/manager-tool-gating.test.mjs`, `test/unit/context-health-gating.test.mjs` | Which sessions get which inspect tools. |
| `test/unit/reserved-tool-names.test.mjs` | The names of the built-in tools. |
| `test/unit/provider-test-plan.test.mjs` | The list of suites for each database, which the new local file joins. |

```bash
cd packages/sdk && node --test test/unit/inspect-viewer-spine.test.mjs test/unit/manager-tool-gating.test.mjs \
  test/unit/context-health-gating.test.mjs test/unit/reserved-tool-names.test.mjs \
  test/unit/provider-test-plan.test.mjs
```

`test/local/inspect-tools.test.js` also covers this tool. It starts real child sessions with a model, so it needs a model credential and is not run here. Its paging and filter assertions describe pages far below 64 KB, which this change does not affect.
