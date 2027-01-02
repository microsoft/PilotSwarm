# Verify that an agent keeps its platform tools

Run each case with a Dedicated sandbox and without one. Use grants that version 0.8.30 saved, not grants made by hand.

## Targeted checks

Run these commands from the repository root after installing dependencies and building the SDK. The second one needs PostgreSQL in `DATABASE_URL`.

```sh
node --test packages/sdk/test/unit/platform-tools-own.test.mjs
(cd packages/sdk && npx vitest run --config vitest.suite.config.js --project local \
  test/local/platform-tools-own.test.js)
```

The first file has 40 tests. The second has 20, with a real worker, the Copilot CLI and a scripted model. Without the change, 27 and 17 of them fail.

| Case | Expected result |
|---|---|
| Sub-agent without a name, with `grant: "none"`, with a limit, or named | It has the artifact tools that its limits allow, and they work. |
| Agent step of a Workflow that an agent or a person started | The same. |
| A person runs an agent-started Workflow again | The run takes the grant over. The step has the tools. |
| `write_artifact` needs a new argument after an update | A sub-agent and an agent step go on. A script pauses the run. |
| The worker has no artifact tools any more | The step goes on without them. For a deployment's tool the run pauses. |
| A step requires `write_artifact` | It completes. Without the tool it fails, and the error names the tool. |
| A named agent lists a tool no more | The run goes on for a platform tool and pauses for a deployment's tool. |
| A package or the parent's program offers a tool with a platform name | The sub-agent gets the platform's tool. |
| An excluded platform tool | It stays excluded. |
| A sub-agent that 0.8.30 saved starts a Workflow | Its script saves the artifact. |
| A script holds the grant of a step, or a visit holds the whole record | The authority check refuses both. |

## Saved grants of 0.8.30

`test/fixtures/platform-tools-grants-0.8.30.json` holds what that version wrote to the database. Session IDs are replaced by `<parent>`.

| Entry | Scene |
|---|---|
| `unnamed`, `named` | The two kinds of sub-agents |
| `program` | A sub-agent whose parent's program had its own `write_artifact` |
| `steps` | The steps of an agent-started Workflow |
| `stepsOfNamedParent` | The same, started by a named sub-agent |

Without a sandbox, the grant in `program` also holds the reference to the parent's tool.

## Final checks

Run the full local suite on the reviewed commit with `./scripts/run-tests.sh`. Run the local project once more with `PS_TEST_PLACE=proc-runtime24`. Every session of the older tests then starts in a sandbox.
