# Design spec: keep the fields of long tool records (issue \#592)

Status: implemented.
Base: `origin/main` at `d96843fa8`.

## (a) Summary

An agent that reviews another agent's tool calls cannot tell which call finished, or whether it worked, when the tool returned a long result.
When a page of records is too large, the newest records are also dropped, and paging back never returns them.
The fix returns every field except the result next to each shortened record. It keeps the newest records, so paging returns every record once.

## (b) Background

PilotSwarm stores what each agent session does as a list of numbered events. A parent agent reads the events of a session that it started with the tool `read_agent_events`, one page at a time, newest page first.

| Name | Meaning |
|---|---|
| `seq` | The number of an event. A higher number is newer. |
| `tool.execution_complete` | The event stored when a tool call ends. Its `data` holds the result, `toolName`, `toolCallId` and `success`. `tool.execution_start` is the event stored when the call begins. |
| `_truncated` | Set to `true` on an event whose `data` was longer than 4,096 characters and was cut. |
| `prevCursor` | The `seq` that the caller passes back to get the next older page. |
| `toolCall` | New. An object with the fields of a shortened tool event, without its result. |

## (c) Repro

A child session ran the `bash` tool 20 times. Each call returned 5,000 characters. Calls with an even number failed. The 20 completions have `seq` 2, 4, 6 and so on up to 40. To keep the example short, the child has no other events. The odd numbers belong to another session. The parent asks for `tool.execution_complete` events with `limit` 50.

| Step | What happens | Value after it |
|---|---|---|
| 1 | The tool reads the page from the store. | 20 events, `seq` 2 to 40 |
| 2 | It turns the `data` of event 2 into text and keeps the first 4,096 characters. | `{"model":"gpt-5.3","result":{"content":"xxxx…` |
| 3 | The text ends inside the result. | No `toolName`, `toolCallId` or `success` |
| 4 | It adds events to the page from the oldest to the newest, and stops at 64 KB. | Events 2 to 30 fit. Events 32 to 40 are dropped |
| 5 | It returns the page. | `prevCursor` is 2, `hasMore` is `true` |
| 6 | The parent asks for events older than 2. | No events. `prevCursor` is `null` |

The parent sees 15 completions. It cannot tell which call each one belongs to, or that some of them failed. It never sees the newest five completions, and nothing tells it that they exist.

## (d) Why it happens

There are two separate causes.

**The identity is lost.** The tool cuts the event as plain text, at a fixed length. The database stores the fields of an object with the shorter names first. `result` has 6 letters, `success` has 7, `toolName` has 8 and `toolCallId` has 10. So the long result always comes before the three values that identify the call.

**The newest events are lost.** The page is filled from the oldest event, so the size limit removes the newest ones. But the cursor only moves to older events. The dropped events are newer than the cursor, so no later page contains them.

The Source References table at the end gives the code lines.

## (e) The fix

When a tool start or completion is shortened, the tool copies every field except `result` from the full record into `toolCall`. A field over 2,048 characters is named instead of copied. When a page is too large, the tool keeps the newest events that fit, and `prevCursor` is the oldest event that it returned.

The same repro with the fix. Bold marks each step that differs.

| Step | What happens | Value after it |
|---|---|---|
| 1 | The tool reads the page from the store. | 20 events, `seq` 2 to 40 |
| 2 | It cuts the `data` text as before. | Same text, `_truncated` is `true` |
| 3 | **It copies every field except `result` from the full record.** | For event 40: `toolName` `bash`, `toolCallId` `call_20`, `success` `false`, `model` `gpt-5.3` |
| 4 | **It adds events from the newest to the oldest, and stops at 64 KB.** | Events 12 to 40 fit. Events 2 to 10 wait for the next page |
| 5 | **It returns the page, oldest event first as before.** | `prevCursor` is 12, `hasMore` is `true` |
| 6 | **The parent asks for events older than 12.** | Events 2 to 10. `prevCursor` is `null` |

The parent now has all 20 completions, each one exactly once, with the call and the outcome of each.

A shortened completion looks like this:

```json
{
  "seq": 40,
  "eventType": "tool.execution_complete",
  "data": "{\"model\":\"gpt-5.3\",\"result\":{\"content\":\"xxxx…",
  "_truncated": true,
  "toolCall": {
    "toolName": "bash",
    "toolCallId": "call_20",
    "durableSessionId": "c",
    "success": false,
    "model": "gpt-5.3"
  }
}
```

**The rule is generic.** It does not list the fields to keep. It returns every field by default, and leaves out only two kinds of oversized value:

| Left out | Why |
|---|---|
| `result` | It can be of any length. Its first part is often still in the cut `data`. |
| Any other field over 2,048 characters | Its size would use up the page. `omittedFields` names it. |

No concrete use case needs these oversized values from this tool today. If one appears, a separate tool that reads one full event can serve it.

Rules for `toolCall`:

- It appears only on a shortened `tool.execution_start` or `tool.execution_complete`, and on their `native.` forms. Those are the calls of a task agent that runs inside the session.
- It holds every top-level field of the stored record except `result`, which can be of any length.
- A field longer than 2,048 characters as JSON text is left out, and its name is listed in `omittedFields`. No value is ever cut. `omittedFields` is absent when nothing was left out.
- `toolName`, `toolCallId`, `durableSessionId` and, on a completion, `success` are always present. Each is `null` when the record does not hold it, or when it is over the size limit. In the second case `omittedFields` names it. Nothing is guessed.
- Every value is returned exactly as it was stored.
- A start is stored without `success`, because the outcome is not known yet. So `toolCall` has none.
- A field that the runtime adds to these records later is included with no code change.
- The values come from the top level of the stored record. Text inside a result that looks like `"success": true` is never read.

## (f) What the fix does not cover

| Case | Example |
|---|---|
| The full result of a long call | The parent still gets only the first 4,096 characters of `data`. |
| Another field over 2,048 characters | A 5,000-character shell command gives `"omittedFields": ["arguments"]`. The parent knows that it exists, but cannot read it whole. |
| Other long events | A long `assistant.message` is cut as before and has no extra object. |
| Partial tool output | A long `tool.execution_partial_result` is cut as before. It is neither a start nor a completion. |
| Orchestration history | `read_execution_history` still cuts each record at 4,096 characters. |
| Values that were never stored | A completion stored without a tool name gives `"toolName": null`. |

## (g) Rejected alternatives

| Alternative | Why it was rejected |
|---|---|
| A new tool that reads one full event | It needs one more call for each shortened event, and loads a long result to read a few small values. It can still be added later. |
| A `metadata_only` argument | The caller must know to ask for it. The default would still lose the values. |
| Shorten only the long field and keep `data` as an object | `data` of a shortened event is a string today. A caller that reads it as text would break. |
| Move the identifying values to the front of the cut text | The text is not valid JSON after the cut, so the caller would have to search in it. Text inside a result could then be taken for a real value. |
| Return a fixed list: the tool name, call ID, session ID and success value | It solves one use case only. The other fields, such as `turnId`, `model`, `error` and short `arguments`, would still be lost, and each new need would be another code change. |
| Return the other fields with no size limit | `arguments`, `fileEdits`, `mcpMeta` and `toolTelemetry` can be as long as a result. One event could then fill the page. |
| Cut a field that is too long | A cut value looks like a real one. A name in `omittedFields` cannot be mistaken for the value. |
| Keep the oldest events and return a cursor to the newer ones | `prevCursor` moves only to older events. A second direction would be a new rule for every caller. |

## (h) Compatibility and risks

| Topic | Effect |
|---|---|
| Events that are not shortened | No change. |
| Shortened events | Same `data` string and `_truncated`. Tool starts and completions gain `toolCall`. |
| Page that fits in 64 KB, counting `toolCall` | Same events and same cursors. |
| Page over 64 KB | It now holds the newest events that fit, not the oldest. This matches the documented first page ("most recent page"). |
| `nextCursor`, `hasMore` | Same rules as before. |
| Limits | The 4,096-character cut and the 64 KB page limit are unchanged. `toolCall` counts toward the page limit, so a page of shortened tool records can hold fewer events. A page that only just fit before can now need a second page. No event is lost. A shortened tool event can have 4,096 characters of `data` plus 2,048 for each field. One event over 64 KB is returned alone. |
| Call ID over 2,048 characters as JSON text | It is `null` and named in `omittedFields`, because a cut ID would not match its start event. |
| Access checks, stored data, database schema | No change. Events that are already stored benefit too. |
| Tool name, arguments and description | No change. |

Everything this change adds: the optional result field `toolCall`, with the stored fields except `result`, and `omittedFields`. There is no new export, flag, event or stored column.

Quality gates: no formal model covers this function, and it writes nothing. The regression tests read through the real PostgreSQL event store.

## (i) Rules relaxed for this change

None.

## Source References

All lines are on `origin/main` `d96843fa8`.

| Fact | Where |
|---|---|
| The limits are 4,096 characters for each event and 64 KB for each page. | `packages/sdk/src/inspect-tools.ts:88-89` |
| `truncateData` cuts the JSON text and returns a string. | `packages/sdk/src/inspect-tools.ts:109-124` |
| `serializeEvents` fills the page from the oldest event and stops at the limit. | `packages/sdk/src/inspect-tools.ts:134-157` |
| `prevCursor` is the oldest event read, even when events were dropped. | `packages/sdk/src/inspect-tools.ts:536-542` |
| `session_events.data` is JSONB. | `packages/sdk/src/cms-migrations.ts:3039-3045` |
| Tool events get `toolName` and `durableSessionId` before they are stored. | `packages/sdk/src/managed-session.ts:5063-5082` |
| A task agent's events then get the `native.` prefix. | `packages/sdk/src/managed-session.ts:5121-5125` |
