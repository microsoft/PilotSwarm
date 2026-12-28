---
name: add-test
description: Add a new integration test to PilotSwarm test suite. Tests verify end-to-end flows through PilotSwarmClient, duroxide orchestration, and the Copilot SDK.
---

For machine setup and provider coverage, read
`docs/developer/contributing/local-ci-and-tests.md` and `.github/CI.md`.
No flag means full PostgreSQL; `--all-providers` adds HDB-specific coverage;
`--with horizondb` runs the complete suite on HDB. Default file concurrency is
8. New SDK test files join additive HDB coverage unless explicitly reviewed in
`scripts/provider-test-coverage.json`. CI requires real HDB and rejects skips.


# Add a New Test

Integration tests live in `packages/sdk/test/local/` as individual `.test.js` files (or in subdirectories like `sub-agents/`). They require a running PostgreSQL database and a GitHub token (in `.env`). Tests use **vitest** with `describe`/`it`.

## Steps

1. **Decide which model the test needs.** Use the scripted model unless the
   model's own behavior is what the test proves (a prompt, a skill, a tool
   description, which model served a turn). Only then call a real model, and add
   the file to `packages/sdk/test/real-model-files.json`; without that entry the
   suite refuses its requests. See "When a test may call a real model" in
   `docs/developer/contributing/local-ci-and-tests.md`.

2. **Create a new test file** in `packages/sdk/test/local/` following this pattern:

```javascript
import { describe, it, beforeAll } from "vitest";
import { createTestEnv, preflightChecks } from "../helpers/local-env.js";
import { withClient } from "../helpers/local-workers.js";
import { assertEqual } from "../helpers/assertions.js";
import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";

const TIMEOUT = 120_000;
useScriptedModel(import.meta.url, { respond: answersFor({ "prompt text": [{ content: "answer" }] }) });

async function testMyFeature(env) {
    await withClient(env, async (client) => {
        const session = await client.createSession();

        console.log("  Sending: prompt text");
        const response = await session.sendAndWait("prompt text", TIMEOUT);

        console.log(`  Response: "${response}"`);
        assertEqual(response, "answer", "Should get the model's answer");
    });
}

describe.concurrent("My Feature", () => {
    beforeAll(async () => { await preflightChecks(); });

    it("My Test Case", { timeout: TIMEOUT }, async () => {
        const env = createTestEnv("my-feature");
        try { await testMyFeature(env); } finally { await env.cleanup(); }
    });
});
```

3. **Add to the vitest config** — the file will be auto-discovered if it matches `test/local/**/*.test.js`. Ensure the vitest config includes the path.

4. **Run the test**:
```bash
cd packages/sdk
npx vitest run test/local/my-feature.test.js              # run just this file
npx vitest run test/local/my-feature.test.js -t "My Test"  # filter by test name
./scripts/run-tests.sh --suite=my-feature                  # via the runner script
```

## Patterns

- **`useScriptedModel(import.meta.url, { respond })`** — a scripted model for the whole file; the worker and the Copilot CLI stay real. `answersFor({ "part of the prompt": [step, step] })` gives the model's steps, and `model().sessionRequests()` returns the requests that the runtime sent.
- **`withClient(env, fn)`** — spins up a co-located worker + client pair, auto-forwards `setSessionConfig`. Use for most tests.
- **Manual worker/client** — for testing specific worker features (e.g., `registerTools`), create them manually outside `withClient`.
- **Tool tests** — set a `let toolCalled = false` flag, assert it's `true` after the prompt.
- **Event tests** — use `session.on()` or `session.getMessages()`, add a `setTimeout` delay for polling.
- **Timer tests** — use `waitThreshold: 0` in client opts to force durable timers even for short waits.
- **CMS validation** — use `createCatalog(env)` and `validateSessionAfterTurn(env, sessionId)` from `test/helpers/cms-helpers.js`.

## Conventions

- **No custom system prompts** — use `client.createSession()` without overriding `systemMessage`. The default agent prompt should be sufficient. If it isn't, fix the product, not the test.
- **No retries** — never add `retry` to test configs. Fix the root cause.
- **Own state only** — the files share one database server. Read your own schema, resolve your own table with `to_regclass`, and use `test/helpers/lock-waits.mjs` to see who waits for your lock.
- Use `describe.concurrent()` for file-level parallelism within the vitest runner.
- Use `TIMEOUT` constant (120s default) for `sendAndWait`.
- Use assertion helpers from `test/helpers/assertions.js`.
- Use `describe`/`it` from `vitest`.
- Log key values with `console.log("  ...")` for debuggability.
- Each test creates its own `env` via `createTestEnv()` for schema isolation.
- If a change adds or modifies a portal keybinding, update the startup keybinding hint/splash and the help dialog/modal at the same time, and add or update validation coverage for the affected user flow when practical.

## Key files
- `packages/sdk/test/local/` — all test files
- `packages/sdk/test/helpers/` — shared helpers (assertions, fixtures, local-env, local-workers, cms-helpers)
- `packages/sdk/vitest.config.js` — vitest configuration
- `scripts/run-tests.sh` — shell runner for all suites
