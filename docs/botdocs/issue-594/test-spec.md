# Test spec: a session that was told to end, ends (issue \#594)

Run the commands on Linux with Node 24. Unset the ambient `PG*` and `AZURE_*` variables. The local tests need a disposable PostgreSQL 16, with `DATABASE_URL` in `.env`. Build first: `npm run build --workspace=packages/sdk`.

## New tests

File: `packages/sdk/test/unit/orchestration-ending-session.test.mjs`. They drive the real, compiled orchestration across continue-as-new on a virtual clock (`test/helpers/orchestration-clock.mjs`). Every activity is a stub.

```bash
cd packages/sdk && node --test test/unit/orchestration-ending-session.test.mjs
SEEDS=4000 node --test test/unit/orchestration-ending-session.test.mjs   # a longer random search
```

| Tests | What they check |
|---|---|
| 12 | done, cancel and delete, each with a prompt and with an answer, each with a sub-agent that ends and with one that never ends. The message is reported once, no turn runs, the command gets one answer, and the session ends as asked. |
| 4 | A prompt and an answer that were queued before done, cancel and delete. With a live sub-agent each is reported once, also across a continue-as-new, and no turn runs. A control without a live sub-agent. A prompt in the queue of a live shutdown that 1.0.88 hands over. |
| 3 | In the sweep that found the command, a last update ends the session, and the message before it is still reported. A command at the sweep's limit still holds the prompt. A schedule that is due behind the prompt does not run. |
| 1 | A sub-agent that is busy at the deadline: `done` and `cancel` leave its turn alone, `delete` stops and deletes it. |
| 1 | The command is found right before a turn starts, with a message behind it. |
| 2 | Work from before the command: two prompts that would both fail, an owed retry, a schedule that comes due. |
| 9 | The poll goes on during a model switch, a context regeneration, and a store write that fails again and again. Three streams of 12 slow messages cross the deadline. They are model switches, prompts behind an intake write that is due again, and prompts in the pre-dispatch sweep. None of them holds the end back. Twelve withdrawn prompts and a slow store do not hold the end back, and one record names them all. A slow continue-as-new does not move the deadline. A full queue is reported once, gets no poll, and no lost timer is reported. |
| 4 | A command after another command. A last report and a later command, or a model switch, in one pass. |
| 2 | Only an undelivered message is reported: a withdrawn message, also a queued one, and a second copy are not. |
| 2 | The issue's sequence, with a returned and with a thrown error. |
| 2 | A session from 1.0.88: an interrupted shutdown goes on and sends its owed retry first, a live one ends. |
| 3 | Controls without a command, and random sessions with and without commands. |

Before the fix 42 of the 45 fail. The three that pass are controls: the command after another command, the sessions without a command, and the random sessions without commands.

One test is added to `packages/app/ui/core/test/fifo-overflow.test.mjs`. It runs a real shutdown with a message. Then it gives the event that the session recorded to the portal's controller. The outbox and the transcript show the message as not delivered. Before the fix the session records no such event, and the test fails.

```bash
cd packages/app && node --test ui/core/test/fifo-overflow.test.mjs
```

## Existing tests of the touched code

```bash
cd packages/sdk && node --test test/unit/*.test.mjs
node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run \
  test/local/child-update-batching.test.js test/local/child-cleanup.test.js test/local/fifo-queue-drain.test.js \
  test/local/fifo-late-cancel-1-0-83.test.js test/local/turn-control-orchestration test/local/orchestration- \
  test/local/session-regen-orchestration.test.js test/local/workflow-agent-turn-failure-orchestration.test.js \
  test/local/workflow-intake-orchestration.test.js test/local/commands- test/local/session-delete-failure.test.js
```

`session-delete-failure.test.js` holds the other half of the `delete` case: the real delete step cancels the orchestration of the session that it names.

One test of `child-update-batching.test.js` changes. The design spec, part (i), lists each line.

## Formal model

The cases of `OwnedRetry` and `TurnLoop` in `docs/formal/session-orchestration` run with TLC 2.19 (`tla2tools.jar` v1.7.4) and Java 21. The commands copy the folder, so the checkout stays clean.

```bash
run=$(mktemp -d) && cp -r docs/formal "$run/formal" && cd "$run/formal/session-orchestration" && ./check-packet.sh
awk -F'\t' '$3 == "OwnedRetry" || $3 == "TurnLoop"' cases.tsv > directed && mv directed cases.tsv
sed -i "s|^[0-9a-f]*  cases.tsv$|$(sha256sum cases.tsv)|" SHA256SUMS
TLA_TOOLS=<folder with tla2tools.jar> ./run-tlc.sh "$run/results"
```
