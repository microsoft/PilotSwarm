# Implementation spec: `toolCall` and complete paging in `read_agent_events` (issue \#592)

The product change is in one file, `packages/sdk/src/inspect-tools.ts`. The tool's proposal document changes with it.

## Files

| File | Change |
|---|---|
| `packages/sdk/src/inspect-tools.ts` | Add `toolCall`, fill the page from the newest event, set `prevCursor` to match. |
| `packages/sdk/test/unit/read-agent-events-tool-call.test.mjs` | New unit tests with a fake catalog. |
| `packages/sdk/test/local/read-agent-events-tool-call.test.js` | New tests through the real PostgreSQL event store. |
| `docs/proposals/read-agent-events-tool.md` | Describe `toolCall` and the page rule. |

## Design rule

Copy every field by default. Do not add a list of fields to keep. Only `result` is skipped by name, and only size leaves out another field. The code names the four identifying fields for one reason. They must be present, as `null`, even when there is no value to return.

## Steps

1. Write both test files. Run them on the unchanged code and confirm that each regression test fails for the expected reason.
2. Add the constant `MAX_TOOL_FIELD_CHARS` (2,048) and the type `ToolCallFields`, a plain record of field names and values.
3. Add the optional field `toolCall?: ToolCallFields` to `SerializedEvent`.
4. Add the function `toolCallFields(event)`. It returns `undefined` unless the type is a tool start or completion, with or without the `native.` prefix. It reads the top-level fields of `event.data`:
   - Start with `toolName`, `toolCallId` and `durableSessionId`, plus `success` for a completion, all `null`.
   - Skip `result`.
   - Copy every other field as stored when its JSON text has at most 2,048 characters. Otherwise add its name to `omittedFields`.

   ```ts
   for (const [name, value] of Object.entries(event.data)) {
       if (name === "result") continue;
       if (JSON.stringify(value).length <= MAX_TOOL_FIELD_CHARS) fields[name] = value;
       else omittedFields.push(name);
   }
   ```
5. In `serializeEvents`, when `truncated` is true, add `toolCall` if `toolCallFields(event)` returns an object.
6. In `serializeEvents`, loop from the last event to the first. Stop when the next event does not fit and at least one event is kept. Reverse the kept events before the return, so the page stays in ascending order.
7. In the `read_agent_events` handler, compute the oldest `seq` for `prevCursor`. When events were dropped for size, use the oldest returned event. Otherwise use the oldest event read, as before. The filter case needs the second rule: a page where no event matches must still move the cursor.
8. Update the proposal document: the return shape and the token guardrails.
9. Build the SDK and run the tests that `test-spec.md` names.

## State table for `prevCursor`

| Events read | Events dropped for size | `hasMore` | `prevCursor` |
|---|---|---|---|
| Fewer than `limit` | No | `false` | `null` (as before) |
| Equal to `limit` | No | `true` | Oldest event read (as before) |
| Any | Yes | `true` | Oldest event returned (new) |

A dropped event is always older than `prevCursor`, so the next page reads it again. A page with matching events keeps at least one of them, and a page with none uses the oldest event read. So the cursor always moves.
