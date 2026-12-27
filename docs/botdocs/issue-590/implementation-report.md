# Issue \#590 Implementation Report

**Status:** published with five open defects. Three review rounds ended, and the last verdict was "changes required". Base: `origin/main` at `d96843fa8`.

## Unresolved findings

The third review reported five blockers. A probe on the reviewed commit `dfc0ee84d` reproduced each one. They are not fixed: the three review rounds had ended, so nobody would have reviewed a further code change.

| # | Finding | What the probe showed | Possible fix |
|---|---|---|---|
| 1 | The main controller and a panel can both send a restored prompt that was never sent. Both use the same message id, so the server normally drops the second. | Two sends for one prompt | Let one controller own the sending of each prompt |
| 2 | A failed cancel of a send whose answer was lost removes the prompt and reports success. The original can still run. | Strip empty, stored copy gone, status "Cancelled pending prompt" | Keep the prompt and report the failure |
| 3 | A new session can get a hole in its transcript when a live event arrives during the first catch-up read. | Events 1, 52, 53 and so on; 2 to 51 cannot be reached | Check the window again after the read, and load it as a whole |
| 4 | A restored prompt that was never sent can go out after its controller stopped. | One send after the stop | Clear the send timers at the stop |
| 5 | A restored prompt that was never sent gets two receipt reads instead of one. | Two reads | Schedule the restore check only for prompts that were tried |

Defects 1, 2, 4 and 5 need a page reload while a prompt waits, or a panel. Defect 3 needs a new session with more than 200 missed events.

## What changed and why

A sent prompt could be in neither the pending strip nor the transcript, although the server had it. The rule is now: a prompt leaves the strip only when the transcript shows it, or when it is cancelled.

| Path | Change |
|---|---|
| A. Receipt re-check after 10 seconds | It puts the receipt into the transcript first. The next sync fills the events before it. |
| A. Open but silent stream | The catalog poll reads events after 10 seconds of silence, once for each change of the session row. |
| B. Older history | Older pages are merged into the current transcript, so events that arrived meanwhile stay. |
| C. Page reload | Waiting prompts are kept in the tab's `sessionStorage` and restored only while under 24 hours old; expired entries for a session are deleted lazily when `list(owner, sessionId)` reads that session, or when the tab closes. A send whose answer was lost is shown with a notice and is never sent again by itself. |
| D. Reconnect (found during the work) | A read keeps its own position. An event that a later live event overtook is inserted at its place. |
| Panels | The first view that shows a prompt gives its receipt to the others. |

## Deviations from the specs

- The specs were updated in each round to match the code.
- The design spec lists the five open defects in section (f).
- The agent-package importer now loads on demand. This was not planned. It keeps the startup code under its existing test limit.

## Tests run

All runs used Node 24.22.1 on a Linux dev box.

| Command | Code | Result |
|---|---|---|
| `node --test ui/core/test/sent-prompt-stays-visible.test.mjs` | `origin/main` sources | 0 pass, 33 fail (expected) |
| same | Final code | 33 pass |
| `node --test web/test/moa-session-outbox-link.test.mjs` | Old panel link | 0 pass, 4 fail (expected) |
| same, with `web/test/sent-prompt-store.test.mjs` | Final code | 7 pass |
| `npm run test:ui` | Final code | 2,228 pass, 0 fail |
| `npm run test:web` | Final code | 379 pass, 0 fail, in the full suite |
| `npm run test:host`, `npm run test:cli` | Final code | 41 and 19 pass |
| Three SDK UI contract files (see `test-spec.md`) | Final code | 81 pass |
| Targeted browser specs: reload, receipts, older history | Final code | 17 pass. Reload and receipts also passed 48 of 48 when repeated. |
| `node scripts/check-repository-privacy.mjs` | Final code | 0 findings |
| `./scripts/run-tests.sh --all-providers`, PostgreSQL 16 only | Final code | Exit code 1, see below |

### Full local suite

| Phase | Result |
|---|---|
| Deploy scripts | 405 pass, 0 fail, 43 skipped |
| SDK unit | 3,546 pass, 0 fail, 1 skipped |
| MCP, host, CLI, web and UI | 0 fail |
| SDK tests on PostgreSQL 16 | 5,149 pass, 20 fail, 31 skipped |

A first attempt stopped before any test, because the local PostgreSQL allowed too few connections. The table shows the second, complete run.

The 20 failures, each file run again alone on this code and on `origin/main`:

| File in `packages/sdk/test/local` | Failed | Alone on this code | Alone on `origin/main` | Cause |
|---|---|---|---|---|
| `model-selection` | 6 | 6 fail | The same 6 fail | `TypeError` in the model-switch cases; not related to the portal |
| `model-selection` | 2 | 2 fail | The same 2 fail | They need a Claude model that this environment lacks |
| `portal-artifacts-binary` | 3 | 3 fail | The same 3 fail | The test's fake runtime has no `getWebhookConfig` |
| `bound-agent-backfill` | 2 | 2 fail | The same 2 fail | "durable history must contain a scheduled turn" |
| `orchestration-composition-rebuild` | 1 | 1 fails | The same 1 fails | Expects `runTurnV6`, gets `runTurnV7` |
| `orchestration-workspace-compat` | 1 | 1 fails | The same 1 fails | The version list has one more entry than the test expects |
| `model-catalog-truth` | 1 | 1 fails | The same 1 fails | It needs a second model that resolves here |
| `model-selection`, "Model Recorded in CMS After Turn" | 1 | Pass | Pass | Uses a live model; not repeatable |
| `cms-seq-nodemap`, "Event seq ordering" | 1 | Pass | Pass | Uses a live model; not repeatable |
| `durability`, "Durable Timer CMS States" | 1 | Pass | Pass | Uses a live model; not repeatable |
| `workflow-definition-test-real-model` | 1 | Pass | Fails | Uses a live model; not repeatable |

## Review rounds

| Round | Verdict | Findings | What was done |
|---|---|---|---|
| 1 | Changes required | 10: receipts below the cursor, skipped pages, double sends, equal text, panels, lost chat items, stale previews, removed sessions, the additions table, weak tests | All fixed |
| 2 | Changes required | 9. Sending: unsafe resend, panel copies sent again, work after a stop. Display: panel-first receipts, panel gaps, a lost known receipt, gaps in new sessions, previews of a newer turn. Documents: the additions table. | All fixed. The automatic resend and the panel copies were removed. |
| 3 | Changes required | 5, listed at the top | Reproduced, not fixed |

## Gates

| Gate | State | Evidence |
|---|---|---|
| F1 Full local suite | Run, exit code 1 | 20 failures: 16 are the same on `origin/main`, and 4 passed alone on this code. No failure was traced to this change. |
| F2 Existing tests | Met | No existing test file changed |
| F3 No workaround | Met | No rule needed to be relaxed |
| F4 Component's own model | Does not apply | `docs/formal` has no model of the portal's client state |
| F5 Independent review | **Not met** | Round 3 ended with "changes required" and five open blockers |
| F6 What the change adds | Met | Section "What this adds" in the design spec |
| F7 No email address of a person | Met | Searched in the diff and the commits |

## Compatibility

No existing test was edited or deleted. No existing export, route, event, setting or stored server state changed. There is no SQL migration and no new orchestration version. One internal behavior changed on purpose: a message with an id no longer clears a waiting prompt by equal text.

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/app/ui/core/test packages/app/web/test packages/sdk/test
```

The second command lists four files, all added (`A`).

## Changelog entry

> **Portal:** a sent prompt stays on screen until the transcript shows it. It no longer disappears when the live stream stalls, while older history loads, or after a reconnect. A page reload in the same tab shows waiting prompts again. (\#590)

## Follow-ups

- Fix the five open defects.
- Add a server read of prompts that are queued but not started. It would show them on other devices, and settle a send whose answer was lost.
- Reconnect a socket that is open but silent.
- Log page loads and socket state in the portal.
- Watch the startup code size: about 4.2 KB are left under the test limit.
- One case in `live-turn.spec.mjs` ("message previews are compact") fails now and then on `origin/main` too. It measures a preview before its Markdown code has loaded.
