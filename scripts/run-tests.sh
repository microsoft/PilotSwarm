#!/bin/bash
# Run the full PilotSwarm local integration test suite using vitest.
#
# Usage:
# Run all suites in parallel (default)
#   ./scripts/run-tests.sh
#
# Run suites in parallel explicitly
#   ./scripts/run-tests.sh --parallel
#
# Run only matching suite(s)
#   ./scripts/run-tests.sh --suite=smoke
#
# Positional form of --suite=smoke
#   ./scripts/run-tests.sh smoke
#
# Force suites to run one at a time
#   ./scripts/run-tests.sh --sequential
#
# Add an external suite to the full gate
#   ./scripts/run-tests.sh --external-test-dir=../plugin/tests
#
# Run only the external suite
#   ./scripts/run-tests.sh --external-only --external-test-dir=../plugin/tests
#
# Run matching external test files only
#   ./scripts/run-tests.sh --external-only --external-test-dir=../plugin/tests --external-test-filter=smoke
#
# Run the baseline and each configured provider overlay
#   ./scripts/run-tests.sh --all-providers
#
# Run the complete suite on HorizonDB, including CMS and orchestration
#   ./scripts/run-tests.sh --with-horizondb
#
# Prerequisites:
#   - For baseline / --all-providers: PostgreSQL and at least one usable model
#     provider (GITHUB_TOKEN or a configured model-provider catalog).
#   - For --with-horizondb: .env.horizondb (or HORIZONDB_ENV_FILE) as a
#     standalone config. It should duplicate any needed .env settings,
#     HORIZON_DATABASE_URL supplies every runtime storage connection.

set -euo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

SDK_DIR="packages/sdk"
ENV_FILE=".env"
HORIZONDB_ENV_FILE="${HORIZONDB_ENV_FILE:-.env.horizondb}"

WITH_HORIZONDB=0
ALL_PROVIDERS=0
HORIZONDB_ADDITIVE=0
EXPECT_PROVIDER=0
EXTERNAL_ONLY=0
COPILOT_SDK_MODE=""
SCRIPT_ARGS=()
EXTERNAL_TEST_DIRS=()
EXTERNAL_TEST_FILTERS=()
EXPECT_EXTERNAL_TEST_DIR=0
EXPECT_EXTERNAL_TEST_FILTER=0
for arg in "$@"; do
    if [ "$EXPECT_PROVIDER" = "1" ]; then
        [ "$arg" = "horizondb" ] || { echo "ERROR: --with expects horizondb"; exit 1; }
        WITH_HORIZONDB=1
        EXPECT_PROVIDER=0
        continue
    fi
    if [ "$EXPECT_EXTERNAL_TEST_DIR" = "1" ]; then
        EXTERNAL_TEST_DIRS+=("$arg")
        EXPECT_EXTERNAL_TEST_DIR=0
        continue
    fi
    if [ "$EXPECT_EXTERNAL_TEST_FILTER" = "1" ]; then
        EXTERNAL_TEST_FILTERS+=("$arg")
        EXPECT_EXTERNAL_TEST_FILTER=0
        continue
    fi
    case "$arg" in
        --help|-h)
            SCRIPT_ARGS+=("$arg")
            ;;
        --copilot-sdk-v2)
            COPILOT_SDK_MODE="v2"
            ;;
        --copilot-sdk-v1)
            COPILOT_SDK_MODE="v1"
            ;;
        --copilot-sdk=*)
            _sdk_val="${arg#--copilot-sdk=}"
            case "$_sdk_val" in
                v1|v2) COPILOT_SDK_MODE="$_sdk_val" ;;
                *) echo "ERROR: --copilot-sdk expects v1 or v2 (got '$_sdk_val')."; exit 1 ;;
            esac
            ;;
        --external-test-dir)
            EXPECT_EXTERNAL_TEST_DIR=1
            ;;
        --external-test-dir=*)
            EXTERNAL_TEST_DIRS+=("${arg#--external-test-dir=}")
            ;;
        --external-only)
            EXTERNAL_ONLY=1
            ;;
        --external-test-filter)
            EXPECT_EXTERNAL_TEST_FILTER=1
            ;;
        --external-test-filter=*)
            EXTERNAL_TEST_FILTERS+=("${arg#--external-test-filter=}")
            ;;
        --with)
            EXPECT_PROVIDER=1
            ;;
        --horizondb-additive)
            WITH_HORIZONDB=1
            HORIZONDB_ADDITIVE=1
            ;;
        --with-horizondb)
            WITH_HORIZONDB=1
            ;;
        --with-horizon)
            echo "ERROR: --with-horizon was renamed to --with-horizondb."
            exit 1
            ;;
        --all-providers)
            ALL_PROVIDERS=1
            ;;
        *)
            SCRIPT_ARGS+=("$arg")
            ;;
    esac
done

print_help() {
        cat <<'EOF'
Usage:
    ./scripts/run-tests.sh                    Run all suites in parallel (default)
    ./scripts/run-tests.sh --parallel         Run all suites in parallel explicitly
    ./scripts/run-tests.sh --sequential       Run all suites sequentially
    ./scripts/run-tests.sh --external-test-dir=<path>
                                               Add an external Vitest directory
    ./scripts/run-tests.sh --external-only --external-test-dir=<path>
                                               Run only explicit external directories
    ./scripts/run-tests.sh --external-test-filter=<substring>
                                               Filter files in external directories
    ./scripts/run-tests.sh --all-providers    Run baseline once, then additive provider coverage
    ./scripts/run-tests.sh --with-horizondb   Run the complete suite on HorizonDB (including CMS)
    ./scripts/run-tests.sh --copilot-sdk-v2   Force Copilot SDK 2.0 (@microsoft/copilot-sdk@2.0.6, protocol 4)
    ./scripts/run-tests.sh --copilot-sdk-v1   Force Copilot SDK 1.0 (@github/copilot-sdk@1.0.34, protocol 3)
    ./scripts/run-tests.sh --copilot-sdk=v1|v2
                                               Explicitly select Copilot SDK version (exports PILOTSWARM_COPILOT_SDK_V2)
    ./scripts/run-tests.sh --suite=<name>     Run matching suite(s)
    ./scripts/run-tests.sh <name>             Same as --suite=<name>
    ./scripts/run-tests.sh <name1> <name2>    Run multiple matching suites
    ./scripts/run-tests.sh --help
    ./scripts/run-tests.sh -h

Examples:
    ./scripts/run-tests.sh smoke
    ./scripts/run-tests.sh wait-affinity
    ./scripts/run-tests.sh session-policy
    ./scripts/run-tests.sh sub-agents reliability
    ./scripts/run-tests.sh workflow-sean-scenario
    ./scripts/run-tests.sh --external-test-dir=../plugin-repo/tests/pilotswarm
    ./scripts/run-tests.sh --external-only --external-test-dir=../plugin-repo/tests/pilotswarm
    ./scripts/run-tests.sh --external-only --external-test-dir=../plugin-repo/tests/pilotswarm --external-test-filter=smoke
    ./scripts/run-tests.sh --all-providers
    ./scripts/run-tests.sh --with-horizondb composition-tiers
    ./scripts/run-tests.sh --with-horizondb embedder-outcomes
    ./scripts/run-tests.sh --suite=contracts --suite=durability --sequential

Notes:
- Suite filters may be positional names or --suite=<name>, and can be mixed.
- --external-test-dir is repeatable. Each directory is run as a separate
  Vitest phase after PilotSwarm's package tests and before its SDK Vitest phase.
  External directories are explicit and optional; the runner never discovers
  sibling repositories automatically.
- --external-only runs only explicitly supplied external directories. It is
  intended for fast consumer/plugin iteration and does not require PilotSwarm's
  database, provider credentials, builds, or built-in test phases.
- --external-test-filter is repeatable and forwards Vitest file-name substring
  filters only to the external directories.
- External test directories cannot currently be combined with suite filters or
  --all-providers. --external-only also cannot be combined with provider modes.
  Those combinations fail fast rather than silently running a partial or
  duplicated external suite.
- Suite filters are substring matches under packages/sdk/test/local. When
    --with-horizondb is active, they also match provider-level integration tests
    under packages/horizon-store/test/integration (for example embedder-outcomes),
    and under test/managed-live when the config sets HORIZON_EMBED_PROVIDER=managed.
- Unknown options fail fast.
- Every run prints a consolidated phase summary at the end (builds, optional
    node suites, and the SDK Vitest result with file/test counts) plus an
    Overall PASS/FAIL line, and exits non-zero if any phase failed. The
    --all-providers path additionally prints its own combined provider summary.
- Set PS_TEST_SKIP_STALE_CLEANUP=1 when using a shared test provider to skip
    only the global before/after stale-schema sweep. This is inherited by both
    --all-providers phases; individual tests still clean their own data.
- No provider flag: the complete stock PostgreSQL suite. HDB routes are cleared.
- --with-horizondb (or --with horizondb): the complete suite with CMS,
    orchestration, facts and graphs all on HORIZON_DATABASE_URL. The standalone
    .env.horizondb config supplies credentials. PLAIN_DATABASE_URL is used only
    for negative controls that intentionally require missing HDB extensions.
- --all-providers: run the complete stock PostgreSQL suite once, then all HDB
    provider tests and the reviewed SDK storage contracts on HorizonDB. Builds,
    unit tests and unrelated SDK permutations are not repeated. New SDK files
    join HDB coverage by default until explicitly reviewed in
    scripts/provider-test-coverage.json. A missing optional HDB config means
    baseline only locally; Microsoft's CI wrapper requires live HDB.
- --horizondb-additive: rerun just that HDB coverage selection after building.
- The SDK files run in two steps. Files that need no real model run first. The
    files of packages/sdk/test/real-model-files.json run after them, two at a
    time, because they share one provider's token limit. A model request that
    the provider refuses fails its test and is named MODEL REQUEST REFUSED.
- Default parallelism is eight SDK test files. Override PS_TEST_MAX_WORKERS or
    use --sequential. On HorizonDB runs PS_TEST_MAX_WORKERS is capped at eight;
    PS_TEST_HORIZONDB_MAX_WORKERS lowers that cap, never raises it. Provider phases themselves run one after the other.
- A full run (no suite filter) also runs the deploy-scripts tests
    (node --test against deploy/scripts/test/*.test.mjs) and the
    mcp-server unit tests (node) before the SDK suites. Set
    SKIP_DEPLOY_SCRIPTS_TESTS=1 or SKIP_MCP_SERVER_TESTS=1 to skip.
    The mcp-server LIVE integration suite is opt-in via
    `npm run test:mcp-server:integration` (or :all).
- Provider-level HorizonDB tests run only when --with-horizondb or
    --all-providers loads a HorizonDB config and HORIZON_DATABASE_URL is set.
    Set SKIP_HORIZON_STORE_TESTS=1 to skip that provider-level stage. A config
    with HORIZON_EMBED_PROVIDER=managed also runs the live ai.embed suite
    (packages/horizon-store/test/managed-live); http configs never do. Embedder
    settings come only from .env.horizondb: inherited HORIZON_EMBED_* and
    PILOTSWARM_EMBED_* shell variables are cleared before it loads. Filtered
    provider-level runs inherit the already-loaded .env.horizondb; they do not
    load packages/horizon-store/.env or fall back to .env. HorizonDB client
    pools default to the provider's throughput-oriented pool cap; override with
    HORIZON_POOL_MAX only when explicitly tuning a run.
EOF
}

if [ "${#SCRIPT_ARGS[@]}" -gt 0 ]; then
    for arg in "${SCRIPT_ARGS[@]}"; do
        case "$arg" in
            --help|-h)
                print_help
                exit 0
                ;;
        esac
    done
fi

if [ "$COPILOT_SDK_MODE" = "v2" ]; then
    export PILOTSWARM_COPILOT_SDK_V2=1
elif [ "$COPILOT_SDK_MODE" = "v1" ]; then
    export PILOTSWARM_COPILOT_SDK_V2=0
fi

copilot_sdk_mode_label() {
    local val
    val="$(printf '%s' "${PILOTSWARM_COPILOT_SDK_V2:-}" | tr '[:upper:]' '[:lower:]')"
    case "$val" in
        1|true|v2) echo "v2 (@microsoft/copilot-sdk@2.0.6, protocol 4)" ;;
        *) echo "v1 (@github/copilot-sdk@1.0.34, protocol 3)" ;;
    esac
}

if [ "$EXPECT_PROVIDER" = "1" ]; then
    echo "ERROR: --with expects horizondb"
    exit 1
fi
if [ "$WITH_HORIZONDB" = "1" ] && [ "$ALL_PROVIDERS" = "1" ]; then
    echo "ERROR: choose --all-providers or --with-horizondb."
    exit 1
fi
if [ "$EXPECT_EXTERNAL_TEST_DIR" = "1" ]; then
    echo "ERROR: --external-test-dir requires a directory path."
    exit 1
fi
if [ "$EXPECT_EXTERNAL_TEST_FILTER" = "1" ]; then
    echo "ERROR: --external-test-filter requires a substring."
    exit 1
fi
for idx in "${!EXTERNAL_TEST_DIRS[@]}"; do
    dir="${EXTERNAL_TEST_DIRS[$idx]}"
    if [ ! -d "$dir" ]; then
        echo "ERROR: external test directory does not exist: $dir"
        exit 1
    fi
    EXTERNAL_TEST_DIRS[$idx]="$(cd "$dir" && pwd -P)"
done

# Build Vitest args before environment setup so --external-only can remain a
# lightweight, provider-independent test path.
VITEST_ARGS=(--run)
SUITE_FILTERS=()
if [ "${#SCRIPT_ARGS[@]}" -gt 0 ]; then
    for arg in "${SCRIPT_ARGS[@]}"; do
        case "$arg" in
            --suite=*) SUITE_FILTERS+=("${arg#--suite=}") ;;
            --sequential)
                VITEST_ARGS=(--run --no-file-parallelism --maxConcurrency=1)
                ;;
            --parallel)
                VITEST_ARGS=(--run)
                ;;
            --*)
                echo "ERROR: unknown option: $arg"
                exit 1
                ;;
            *)
                SUITE_FILTERS+=("$arg")
                ;;
        esac
    done
fi

if [ "$HORIZONDB_ADDITIVE" = "1" ] && { [ "${#SUITE_FILTERS[@]}" -gt 0 ] || [ "${#EXTERNAL_TEST_DIRS[@]}" -gt 0 ]; }; then
    echo "ERROR: --horizondb-additive runs its complete reviewed selection; use --with-horizondb for filters or external suites."
    exit 1
fi

if [ "${#EXTERNAL_TEST_DIRS[@]}" -gt 0 ] && [ "${#SUITE_FILTERS[@]}" -gt 0 ]; then
    echo "ERROR: --external-test-dir cannot be combined with suite filters."
    exit 1
fi
if [ "${#EXTERNAL_TEST_DIRS[@]}" -gt 0 ] && [ "$ALL_PROVIDERS" = "1" ]; then
    echo "ERROR: --external-test-dir cannot be combined with --all-providers."
    exit 1
fi
if [ "$EXTERNAL_ONLY" = "1" ] && [ "${#EXTERNAL_TEST_DIRS[@]}" -eq 0 ]; then
    echo "ERROR: --external-only requires at least one --external-test-dir."
    exit 1
fi
if [ "${#EXTERNAL_TEST_FILTERS[@]}" -gt 0 ] && [ "${#EXTERNAL_TEST_DIRS[@]}" -eq 0 ]; then
    echo "ERROR: --external-test-filter requires at least one --external-test-dir."
    exit 1
fi
if [ "$EXTERNAL_ONLY" = "1" ] && { [ "$WITH_HORIZONDB" = "1" ] || [ "$ALL_PROVIDERS" = "1" ]; }; then
    echo "ERROR: --external-only cannot be combined with provider modes."
    exit 1
fi

run_external_vitest_dir() {
    local dir="$1"
    shift
    (
        cd "$REPO_ROOT"
        PILOTSWARM_EXTERNAL_TEST_ROOT="$dir" \
            node node_modules/vitest/vitest.mjs \
            --config scripts/external-vitest.config.mjs \
            "$@"
    )
}

if [ "$EXTERNAL_ONLY" = "1" ]; then
    for dir in "${EXTERNAL_TEST_DIRS[@]}"; do
        echo "🧪 Running external tests ($(basename "$dir"))..."
        run_external_vitest_dir "$dir" "${VITEST_ARGS[@]}" "${EXTERNAL_TEST_FILTERS[@]}" \
            || { echo "❌ External tests failed: $dir"; exit 1; }
    done
    echo "Overall result: PASS"
    exit 0
fi

if { [ "$WITH_HORIZONDB" != "1" ] || [ "$ALL_PROVIDERS" = "1" ]; } && [ ! -f "$ENV_FILE" ]; then
    echo "ERROR: $ENV_FILE not found. Create it with DATABASE_URL and a configured provider credential (GITHUB_TOKEN or BYOK)."
    exit 1
fi

horizondb_provider_configured() {
    if [ -f "$HORIZONDB_ENV_FILE" ]; then
        return 0
    fi
    return 1
}

ALL_PROVIDER_PHASE_NAMES=()
ALL_PROVIDER_PHASE_LABELS=()
ALL_PROVIDER_PHASE_JSONS=()
ALL_PROVIDER_PHASE_CODES=()

append_all_provider_result() {
    ALL_PROVIDER_PHASE_NAMES+=("$1")
    ALL_PROVIDER_PHASE_LABELS+=("$2")
    ALL_PROVIDER_PHASE_JSONS+=("$3")
    ALL_PROVIDER_PHASE_CODES+=("$4")
}

run_all_provider_phase() {
    local phase_no="$1"
    local phase_total="$2"
    local phase_key="$3"
    local phase_label="$4"
    shift 4

    local json_file="$ALL_PROVIDERS_RESULT_DIR/${phase_key}.sdk.json"
    local child_args=()
    if [ -n "$COPILOT_SDK_MODE" ]; then
        child_args+=("--copilot-sdk=$COPILOT_SDK_MODE")
    fi
    if [ "$#" -gt 0 ]; then
        child_args+=("$@")
    fi
    if [ "${#SCRIPT_ARGS[@]}" -gt 0 ]; then
        child_args+=("${SCRIPT_ARGS[@]}")
    fi

    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "Provider phase $phase_no/$phase_total [$phase_key]: $phase_label"
    echo "Started: $(date '+%Y-%m-%d %H:%M:%S %Z')"
    echo "SDK result JSON: $json_file"
    if [ "${#child_args[@]}" -gt 0 ]; then
        echo "Command: $0 ${child_args[*]}"
    else
        echo "Command: $0"
    fi
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

    set +e
    if [ "${#child_args[@]}" -gt 0 ]; then
        env \
            PILOTSWARM_TEST_PHASE="$phase_key" \
            PILOTSWARM_TEST_PHASE_LABEL="$phase_label" \
            VITEST_JSON_OUTPUT_FILE="$json_file" \
            "$0" "${child_args[@]}"
    else
        env \
            PILOTSWARM_TEST_PHASE="$phase_key" \
            PILOTSWARM_TEST_PHASE_LABEL="$phase_label" \
            VITEST_JSON_OUTPUT_FILE="$json_file" \
            "$0"
    fi
    local exit_code="$?"
    set -e

    append_all_provider_result "$phase_key" "$phase_label" "$json_file" "$exit_code"

    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    if [ "$exit_code" = "0" ]; then
        echo "Provider phase $phase_no/$phase_total [$phase_key]: PASS"
    else
        echo "Provider phase $phase_no/$phase_total [$phase_key]: FAIL (exit $exit_code)"
    fi
    echo "Finished: $(date '+%Y-%m-%d %H:%M:%S %Z')"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
}

print_phase_json_summary() {
    local phase_key="$1"
    local json_file="$2"
    if [ ! -s "$json_file" ]; then
        echo "    SDK result JSON: not written (phase failed before SDK Vitest completed or was interrupted)"
        return 0
    fi

    node - "$phase_key" "$json_file" <<'NODE'
const fs = require("fs");
const path = require("path");

const [phaseKey, jsonFile] = process.argv.slice(2);
const report = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
const suites = report.testResults ?? [];
const totalFiles = suites.length;
const failedFiles = suites.filter((suite) => {
    const assertions = suite.assertionResults ?? [];
    return suite.status === "failed" || assertions.some((item) => item.status === "failed");
}).length;
const skippedFiles = suites.filter((suite) => {
    const assertions = suite.assertionResults ?? [];
    return assertions.length > 0 && assertions.every((item) => item.status === "pending" || item.status === "skipped");
}).length;
const passedFiles = Math.max(0, totalFiles - failedFiles - skippedFiles);
const totalTests = report.numTotalTests ?? 0;
const passedTests = report.numPassedTests ?? 0;
const failedTests = report.numFailedTests ?? 0;
const skippedTests = report.numPendingTests ?? 0;
const todoTests = report.numTodoTests ?? 0;

console.log(`    SDK files: ${passedFiles} passed, ${failedFiles} failed, ${skippedFiles} skipped (${totalFiles} total)`);
console.log(`    SDK tests: ${passedTests} passed, ${failedTests} failed, ${skippedTests} skipped, ${todoTests} todo (${totalTests} total)`);

const failedSuites = [];
const failedEntries = [];
for (const suite of suites) {
  const suiteName = suite.name || suite.file || "(unknown suite)";
  const rel = path.relative(process.cwd(), suiteName).replaceAll(path.sep, "/");
  const display = rel.startsWith("..") ? suiteName : rel;
  const assertions = suite.assertionResults ?? [];
  const suiteFailed = assertions.some((item) => item.status === "failed") || suite.status === "failed";
  if (suiteFailed) failedSuites.push(display);
  for (const item of assertions) {
    if (item.status !== "failed") continue;
    failedEntries.push({ file: display, name: item.fullName || item.title || "(unknown test)" });
  }
}

if (failedEntries.length === 0) {
  console.log("    Failed tests: none");
    process.exit(0);
}

console.log("    Failed tests:");
for (const entry of failedEntries) {
  console.log(`      FAIL ${entry.file} > ${entry.name}`);
}

const filters = [...new Set(failedSuites
  .filter((file) => file.startsWith("test/local/") || file.includes("/test/local/"))
  .map((file) => file.replace(/^.*test\/local\//, "").replace(/\.test\.js$/, "").split("/").pop())
)].sort();

if (filters.length > 0) {
  const mode = phaseKey === "horizondb" ? " --with-horizondb" : "";
  const sdkVal = String(process.env.PILOTSWARM_COPILOT_SDK_V2 ?? "").toLowerCase();
  const sdkFlag = (sdkVal === "1" || sdkVal === "true" || sdkVal === "v2") ? " --copilot-sdk-v2" : "";
  console.log(`    SDK rerun: ./scripts/run-tests.sh${mode}${sdkFlag} ${filters.join(" ")}`);
}
NODE
}

print_all_providers_summary() {
    local final_exit=0
    local passed_phases=0
    local failed_phases=0
    local failed_tests=0
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "Combined provider summary"
    echo "Copilot SDK: $(copilot_sdk_mode_label)"
    echo "Result files: $ALL_PROVIDERS_RESULT_DIR"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

    local idx
    for ((idx = 0; idx < ${#ALL_PROVIDER_PHASE_NAMES[@]}; idx++)); do
        local phase_key="${ALL_PROVIDER_PHASE_NAMES[$idx]}"
        local phase_label="${ALL_PROVIDER_PHASE_LABELS[$idx]}"
        local json_file="${ALL_PROVIDER_PHASE_JSONS[$idx]}"
        local exit_code="${ALL_PROVIDER_PHASE_CODES[$idx]}"
        local status="PASS"
        if [ "$exit_code" != "0" ]; then
            status="FAIL"
            final_exit=1
            failed_phases=$((failed_phases + 1))
        else
            passed_phases=$((passed_phases + 1))
        fi

        local phase_failed_tests=0
        if [ -s "$json_file" ]; then
            phase_failed_tests="$(node -e 'const fs=require("fs"); const r=JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(r.numFailedTests || 0)' "$json_file")"
        fi
        failed_tests=$((failed_tests + phase_failed_tests))

        echo "[$phase_key] $phase_label: $status (exit $exit_code)"
        echo "    sdk-json: $json_file"
        print_phase_json_summary "$phase_key" "$json_file"
    done

    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "Provider phases: ${passed_phases} passed, ${failed_phases} failed, ${failed_tests} failed test entry/entries across all phases."
    if [ "$final_exit" = "0" ]; then
        echo "Combined provider result: PASS"
    else
        echo "Combined provider result: FAIL"
    fi
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    return "$final_exit"
}

if [ "$ALL_PROVIDERS" = "1" ]; then
    if [ "${#SUITE_FILTERS[@]}" -gt 0 ]; then
        echo "ERROR: --all-providers is a complete coverage plan; use a single provider mode for suite filters."
        exit 1
    fi
    if [ -z "${PS_TEST_MAX_WORKERS:-}" ]; then
        export PS_TEST_MAX_WORKERS=8
        echo "🧪 --all-providers: defaulting PS_TEST_MAX_WORKERS=8 for each provider pass."
    fi

    ALL_PROVIDERS_RESULT_DIR="${PILOTSWARM_TEST_RESULTS_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/pilotswarm-run-tests-all-providers.XXXXXX")}"
    mkdir -p "$ALL_PROVIDERS_RESULT_DIR"
    HORIZONDB_PHASE_CONFIGURED=0
    if horizondb_provider_configured; then
        HORIZONDB_PHASE_CONFIGURED=1
    fi
    PHASE_TOTAL=1
    if [ "$HORIZONDB_PHASE_CONFIGURED" = "1" ]; then
        PHASE_TOTAL=2
    fi

    run_all_provider_phase 1 "$PHASE_TOTAL" "base" "baseline default provider (PgFactStore)"

    if [ "$HORIZONDB_PHASE_CONFIGURED" = "1" ]; then
        run_all_provider_phase 2 "$PHASE_TOTAL" "horizondb" "HorizonDB storage contracts and SDK integration" --horizondb-additive
    else
        echo "⏭  No HorizonDB provider config found; --all-providers completed baseline only."
    fi

    print_all_providers_summary
    exit "$?"
fi

# ─── Phase tracking for the single-run (non --all-providers) summary ─────────
# A normal run executes several phases (builds, optional node-based suites,
# then the SDK Vitest run). The script historically ended in `exec npx vitest`,
# so on success only Vitest's own summary printed and the earlier phases had no
# roll-up. Record each phase here and print a consolidated summary at the end.
RUN_PHASE_LABELS=()
RUN_PHASE_RESULTS=()
VITEST_PHASE_FAILED=0
TEST_REPORT_PHASE="${PILOTSWARM_TEST_PHASE:-base}"
if [ "$WITH_HORIZONDB" = "1" ]; then TEST_REPORT_PHASE="${PILOTSWARM_TEST_PHASE:-horizondb}"; fi
record_run_phase() {
    RUN_PHASE_LABELS+=("$1")
    RUN_PHASE_RESULTS+=("$2")
}

# CI collects the complete initial execution before deciding whether its total
# failure count permits one sequential verification. Ordinary local runs remain
# strict/fail-fast, and never enter this reporting path implicitly.
run_recorded_vitest() {
    local report="$1"
    local directory="$2"
    shift 2
    mkdir -p "$(dirname "$report")" || return 1
    rm -f "$report" "$report.health.json" "$report.exit.json" || return 1
    local code=0
    if (cd "$directory" && umask 077 && \
        PILOTSWARM_TEST_HEALTH_FILE="$report.health.json" "$@" \
        --reporter=default --reporter=json "--outputFile=$report" \
        "--reporter=$REPO_ROOT/scripts/vitest-run-health-reporter.mjs"); then
        code=0
    else
        code=$?
        VITEST_PHASE_FAILED=1
    fi
    (umask 077; printf '{"exitCode":%s}\n' "$code" > "$report.exit.json") || return 1
    return "$code"
}

# Build once in --all-providers; the additive child uses those same artifacts.
if [ "$HORIZONDB_ADDITIVE" != "1" ]; then
# Build
echo "🔨 Building TypeScript..."
(cd "$SDK_DIR" && npm run build) || { echo "❌ Build failed"; exit 1; }
record_run_phase "TypeScript build" "PASS"

# Build the app MCP server (its tests import from packages/app/mcp/dist/...).
# Cheap incremental tsc — only rebuilds when sources changed.
(cd "$REPO_ROOT/packages/app" && npm run build:mcp) \
    || { echo "❌ mcp-server build failed"; exit 1; }
record_run_phase "mcp-server build" "PASS"
fi

# Run the deploy-scripts test suite (Node `node --test`, not vitest) when
# no SDK suite filter is in effect. The deploy orchestrator's helpers
# live under deploy/scripts/test/*.test.mjs and are wired through the
# top-level "test:deploy-scripts" npm script. Per repo convention every
# test file must be runnable from this entrypoint, so we always run them
# as part of a full local test pass. If any --suite=<name> or positional
# suite filter is supplied, we are scoping to specific SDK suites and
# skip this stage so iteration loops stay fast.
run_deploy_scripts_tests() {
    if [ "${SKIP_DEPLOY_SCRIPTS_TESTS:-0}" = "1" ]; then
        echo "⏭  Skipping deploy-scripts tests (SKIP_DEPLOY_SCRIPTS_TESTS=1)."
        record_run_phase "deploy-scripts tests" "SKIPPED"
        return 0
    fi
    echo "🧪 Running deploy-scripts tests (node --test)..."
    (cd "$REPO_ROOT" && npm run --silent test:deploy-scripts) \
        || { echo "❌ deploy-scripts tests failed"; exit 1; }
    record_run_phase "deploy-scripts tests" "PASS"
}

# Run the mcp-server unit suite when no SDK suite filter is in effect.
# The mcp-server has a small pure-mock unit test (no DB, no Copilot) plus
# LIVE integration smokes that are opt-in via test:mcp-server:integration.
# Mirrors the deploy-scripts pattern. Set SKIP_MCP_SERVER_TESTS=1 to skip.
run_mcp_server_tests() {
    if [ "${SKIP_MCP_SERVER_TESTS:-0}" = "1" ]; then
        echo "⏭  Skipping mcp-server tests (SKIP_MCP_SERVER_TESTS=1)."
        record_run_phase "mcp-server unit tests" "SKIPPED"
        return 0
    fi
    echo "🧪 Running mcp-server unit tests (node)..."
    (cd "$REPO_ROOT" && npm run --silent test:mcp-server) \
        || { echo "❌ mcp-server tests failed"; exit 1; }
    record_run_phase "mcp-server unit tests" "PASS"
}

# The node --test suites: packages/sdk/test/unit and the packages/app
# workspaces (host, cli, web, ui, mcp). They were reachable ONLY through their own npm
# scripts, so a full local pass reported green without ever running 500+
# tests — including the surface-parity guard, which exists precisely to fail
# when the HTTP, MCP and agent-tool surfaces drift apart.
#
# --env-file=.env is load-bearing, not decoration. These suites construct a
# worker, which reads the repo-root .model_providers.json, whose defaultModel
# names a provider whose key lives in .env. Without it the registry drops the
# provider, the default becomes invalid, and six unrelated tests fail with a
# message about model configuration.
run_sdk_unit_tests() {
    if [ "${SKIP_SDK_UNIT_TESTS:-0}" = "1" ]; then
        echo "⏭  Skipping SDK unit tests (SKIP_SDK_UNIT_TESTS=1)."
        record_run_phase "SDK unit tests" "SKIPPED"
        return 0
    fi
    echo "🧪 Running SDK unit tests (node --test)..."
    (cd "$REPO_ROOT" && node --env-file-if-exists=.env --test packages/sdk/test/unit/*.test.mjs packages/sdk/api/test/*.test.mjs) \
        || { echo "❌ SDK unit tests failed"; exit 1; }
    record_run_phase "SDK unit tests" "PASS"
    (cd "$REPO_ROOT/packages/horizon-store" && npm run --silent build) \
        || { echo "❌ horizon-store build failed"; exit 1; }
    if [ -n "${PILOTSWARM_TEST_RESULTS_DIR:-}" ]; then
        if run_recorded_vitest "$PILOTSWARM_TEST_RESULTS_DIR/$TEST_REPORT_PHASE.horizon-unit.json" \
            "$REPO_ROOT/packages/horizon-store" npm test --; then
            record_run_phase "horizon-store unit tests" "PASS"
        else
            record_run_phase "horizon-store unit tests" "FAIL"
        fi
    else
        (cd "$REPO_ROOT/packages/horizon-store" && npm test) \
            || { echo "❌ horizon-store unit tests failed"; exit 1; }
        record_run_phase "horizon-store unit tests" "PASS"
    fi
}

run_app_tests() {
    if [ "${SKIP_APP_TESTS:-0}" = "1" ]; then
        echo "⏭  Skipping packages/app tests (SKIP_APP_TESTS=1)."
        record_run_phase "packages/app tests" "SKIPPED"
        return 0
    fi
    echo "🧪 Running packages/app tests (host + cli + web + ui + mcp)..."
    (cd "$REPO_ROOT" && npm test --prefix packages/app) \
        || { echo "❌ packages/app tests failed"; exit 1; }
    record_run_phase "packages/app tests" "PASS"
}

run_external_tests() {
    if [ "${#EXTERNAL_TEST_DIRS[@]}" -eq 0 ]; then
        return 0
    fi

    local dir
    local label
    local external_args=(--run)
    if [[ " ${VITEST_ARGS[*]} " == *" --no-file-parallelism "* ]]; then
        external_args+=(--no-file-parallelism --maxConcurrency=1)
    fi

    for dir in "${EXTERNAL_TEST_DIRS[@]}"; do
        label="external tests ($(basename "$dir"))"
        echo "🧪 Running $label..."
        run_external_vitest_dir "$dir" "${external_args[@]}" "${EXTERNAL_TEST_FILTERS[@]}" || {
            record_run_phase "$label" "FAIL"
            echo "❌ $label failed"
            exit 1
        }
        record_run_phase "$label" "PASS"
    done
}

# True when the loaded HorizonDB config selects the managed (ai.embed) embedder.
horizon_embed_managed() {
    local provider
    provider="$(printf '%s' "${HORIZON_EMBED_PROVIDER:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
    [ "$provider" = "managed" ]
}

# Run the @pilotswarm/horizon-store LIVE integration suite (the provider-level
# graph / ACL / crawl / harvester / embedder scenarios the SDK gating tests
# stub out) only when a provider overlay is explicitly enabled. OPT-IN: skipped
# cleanly in the default-provider run or when SKIP_HORIZON_STORE_TESTS=1.
run_horizon_store_tests() {
    local targets=("$@")
    if [ "${SKIP_HORIZON_STORE_TESTS:-0}" = "1" ]; then
        echo "⏭  Skipping horizon-store integration tests (SKIP_HORIZON_STORE_TESTS=1)."
        record_run_phase "horizon-store integration" "SKIPPED"
        return 0
    fi
    if [ "$WITH_HORIZONDB" != "1" ] && [ "$ALL_PROVIDERS" != "1" ]; then
        echo "⏭  Skipping horizon-store integration tests (provider overlay not enabled)."
        record_run_phase "horizon-store integration" "SKIPPED"
        return 0
    fi
    if [ -z "${HORIZON_DATABASE_URL:-}" ]; then
        echo "⏭  Skipping horizon-store integration tests (HORIZON_DATABASE_URL not set)."
        record_run_phase "horizon-store integration" "SKIPPED"
        return 0
    fi
    local display="all integration tests"
    if [ "${#targets[@]}" -gt 0 ]; then
        display="${targets[*]}"
    else
        targets=(test/integration)
        # A managed config also needs live ai.embed coverage; http CI never runs it.
        if horizon_embed_managed; then
            targets+=(test/managed-live)
            display="all integration and managed-live tests"
        fi
    fi
    echo "🧪 Running @pilotswarm/horizon-store integration tests (live HorizonDB): $display"
    (cd "$REPO_ROOT/packages/horizon-store" && npm run --silent build) \
        || { echo "❌ horizon-store build failed"; exit 1; }
    if [ -n "${PILOTSWARM_TEST_RESULTS_DIR:-}" ]; then
        if run_recorded_vitest "$PILOTSWARM_TEST_RESULTS_DIR/$TEST_REPORT_PHASE.horizon-integration.json" \
            "$REPO_ROOT/packages/horizon-store" node "$REPO_ROOT/node_modules/vitest/vitest.mjs" "${VITEST_ARGS[@]}" "${targets[@]}"; then
            record_run_phase "horizon-store integration" "PASS"
        else
            record_run_phase "horizon-store integration" "FAIL"
        fi
    else
        (cd "$REPO_ROOT/packages/horizon-store" && node ../../node_modules/vitest/vitest.mjs "${VITEST_ARGS[@]}" "${targets[@]}") \
            || { echo "❌ horizon-store integration tests failed"; exit 1; }
        record_run_phase "horizon-store integration" "PASS"
    fi
}

# Print a consolidated phase roll-up for a single (non --all-providers) run.
# $1 = SDK Vitest JSON result file (may be empty/missing), $2 = Vitest exit code.
print_run_summary() {
    local sdk_json="$1"
    local sdk_code="$2"
    local sdk_label="${3-SDK vitest}"
    local overall_code="${4-$sdk_code}"
    echo ""
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "Local test run summary"
    echo "Copilot SDK: $(copilot_sdk_mode_label)"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    local idx
    for ((idx = 0; idx < ${#RUN_PHASE_LABELS[@]}; idx++)); do
        printf '  %-32s %s\n' "${RUN_PHASE_LABELS[$idx]}" "${RUN_PHASE_RESULTS[$idx]}"
    done

    if [ -n "$sdk_label" ]; then
        local sdk_status="PASS"
        if [ "$sdk_code" != "0" ]; then
            sdk_status="FAIL (exit $sdk_code)"
        fi
        printf '  %-32s %s\n' "$sdk_label" "$sdk_status"
    fi

    # Detailed file/test breakdown and, on failure, the exact failing tests plus
    # a ready-to-paste rerun command — parsed from the Vitest JSON report.
    if [ -n "$sdk_label" ] && [ -s "$sdk_json" ]; then
        node - "$sdk_json" <<'NODE'
const fs = require("fs");
const path = require("path");
const jsonFile = process.argv[2];
let report;
try { report = JSON.parse(fs.readFileSync(jsonFile, "utf8")); } catch { process.exit(0); }
const suites = report.testResults ?? [];
const failedFiles = new Set();
const failedEntries = [];
for (const suite of suites) {
    const suiteName = suite.name || suite.file || "";
    const rel = path.relative(process.cwd(), suiteName).split(path.sep).join("/");
    const display = rel.startsWith("..") ? suiteName : rel;
    const assertions = suite.assertionResults ?? [];
    const suiteFailed = suite.status === "failed" || assertions.some((a) => a.status === "failed");
    if (suiteFailed) failedFiles.add(display);
    for (const a of assertions) {
        if (a.status === "failed") failedEntries.push({ file: display, name: a.fullName || a.title || "(unknown test)" });
    }
}
const totalFiles = suites.length;
const failedFileCount = failedFiles.size;
const passedFileCount = Math.max(0, totalFiles - failedFileCount);
const tPass = report.numPassedTests ?? 0;
const tFail = report.numFailedTests ?? 0;
const tSkip = (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0);
const tTotal = report.numTotalTests ?? 0;
console.log(`    files: ${passedFileCount} passed, ${failedFileCount} failed (${totalFiles} total)`);
console.log(`    tests: ${tPass} passed, ${tFail} failed, ${tSkip} skipped (${tTotal} total)`);
if (failedEntries.length > 0) {
    console.log(`    failed tests:`);
    for (const e of failedEntries) console.log(`      FAIL ${e.file} > ${e.name}`);
}
const filters = [...new Set([...failedFiles]
    .filter((f) => f.includes("test/local/"))
    .map((f) => f.replace(/^.*test\/local\//, "").replace(/\.test\.js$/, "").split("/").pop()))]
    .sort();
if (filters.length > 0) {
    const sdkVal = String(process.env.PILOTSWARM_COPILOT_SDK_V2 ?? "").toLowerCase();
    const sdkFlag = (sdkVal === "1" || sdkVal === "true" || sdkVal === "v2") ? " --copilot-sdk-v2" : "";
    console.log(`    re-run failed suite(s):`);
    console.log(`      ./scripts/run-tests.sh${sdkFlag} ${filters.join(" ")}`);
}
NODE
        if [ "$sdk_code" != "0" ]; then
            printf '    full json: %s\n' "$sdk_json"
        fi
    fi
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    if [ "$overall_code" = "0" ]; then
        echo "Overall: PASS"
    else
        echo "Overall: FAIL"
    fi
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
}

# Run the SDK Vitest pass and print the phase summary afterwards.
# Child invocations from --all-providers set VITEST_JSON_OUTPUT_FILE and rely on
# the parent to print the combined provider summary, so preserve the historical
# exec behavior there (the parent reads the JSON we write). For a normal single
# run we capture Vitest's result instead of exec-ing, so we can print a roll-up.
run_sdk_vitest_and_summarize() {
    if [ -n "${PILOTSWARM_TEST_RESULTS_DIR:-}" ]; then
        local report="$PILOTSWARM_TEST_RESULTS_DIR/$TEST_REPORT_PHASE.sdk.json"
        local sdk_code=0
        if run_recorded_vitest "$report" "$REPO_ROOT/$SDK_DIR" \
            node "$REPO_ROOT/node_modules/vitest/vitest.mjs" "${VITEST_ARGS[@]}" "$@"; then
            sdk_code=0
        else
            sdk_code=$?
        fi
        local overall_code=0
        if [ "$sdk_code" != "0" ] || [ "$VITEST_PHASE_FAILED" != "0" ]; then overall_code=1; fi
        print_run_summary "$report" "$sdk_code" "SDK vitest" "$overall_code"
        trap - EXIT
        cleanup_test_state || exit 1
        (umask 077; printf '{"exitCode":%s}\n' "$overall_code" \
            > "$PILOTSWARM_TEST_RESULTS_DIR/$TEST_REPORT_PHASE.complete.json") || exit 1
        exit "$overall_code"
    fi
    if [ -n "${VITEST_JSON_OUTPUT_FILE:-}" ]; then
        mkdir -p "$(dirname "$VITEST_JSON_OUTPUT_FILE")"
        VITEST_ARGS+=(--reporter=default --reporter=json "--outputFile=$VITEST_JSON_OUTPUT_FILE")
        exec npx vitest "${VITEST_ARGS[@]}" "$@"
    fi

    local sdk_json
    sdk_json="$(mktemp "${TMPDIR:-/tmp}/pilotswarm-run-tests-sdk.XXXXXX")"
    VITEST_ARGS+=(--reporter=default --reporter=json "--outputFile=$sdk_json")

    set +e
    npx vitest "${VITEST_ARGS[@]}" "$@"
    local sdk_code=$?
    set -e

    # On failure, retain the JSON report at a stable path so the failing tests
    # can be re-inspected without re-running the whole suite.
    local report_path="$sdk_json"
    if [ "$sdk_code" != "0" ]; then
        report_path="${TMPDIR:-/tmp}/pilotswarm-last-sdk-failures.json"
        mv -f "$sdk_json" "$report_path" 2>/dev/null || report_path="$sdk_json"
    fi

    print_run_summary "$report_path" "$sdk_code"

    if [ "$sdk_code" = "0" ]; then
        rm -f "$report_path"
    fi
    exit "$sdk_code"
}

HORIZONDB_ENV_KEYS=(
    HORIZON_DATABASE_URL
    HORIZON_FACTS_SCHEMA
    HORIZON_GRAPH_DATABASE_URL
    HORIZON_GRAPH_SCHEMA
    HORIZON_GRAPH_REGISTRY_SCHEMA
    HORIZON_NAMESPACE_CACHE_TTL_MS
    HORIZON_EMBED_PROVIDER
    HORIZON_EMBED_ALIAS
    HORIZON_EMBED_TPM_BUDGET
    HORIZON_EMBED_URL
    HORIZON_EMBED_MODEL
    HORIZON_EMBED_DIM
    HORIZON_EMBED_API_KEY
    HORIZON_EMBED_API_KEY_HEADER
    HORIZON_EMBED_BEARER
)

HORIZONDB_STANDALONE_ENV_KEYS=(
    DATABASE_URL
    TEST_DATABASE_URL
    PS_TEST_DATABASE_URL
    GITHUB_TOKEN
    PILOTSWARM_RUNTIME_PROVIDER
    PILOTSWARM_RUNTIME_URL
    PILOTSWARM_SESSION_CATALOG_URL
    PILOTSWARM_RUNTIME_SESSION_CATALOG_URL
    PILOTSWARM_DUROXIDE_URL
    PILOTSWARM_FACTSTORE_URL
    PILOTSWARM_FACTS_SCHEMA
    PILOTSWARM_GRAPH_URL
    PILOTSWARM_GRAPH_SCHEMA
)

clear_horizondb_env() {
    local key
    for key in "${HORIZONDB_ENV_KEYS[@]}"; do
        unset "$key"
    done
}

clear_standalone_horizondb_env() {
    clear_horizondb_env
    local key
    for key in "${HORIZONDB_STANDALONE_ENV_KEYS[@]}"; do
        unset "$key"
    done
    # Embedder settings come only from the standalone file: an inherited
    # PILOTSWARM_EMBED_* (the SDK's fallback names) or HORIZON_EMBED_* must not
    # switch the run to another embedder mode or endpoint.
    for key in $(compgen -v HORIZON_EMBED_) $(compgen -v PILOTSWARM_EMBED_); do
        unset "$key"
    done
}

# Load a .env file as DATA, not as shell.
#
# This used to `source` the file with `set -a`, which makes the shell interpret
# every value. A connection string containing `&` (query params like
# `?sslmode=require&connect_timeout=10`) is then read as a command separator, so
# the variable silently never reaches the environment. That is what made the
# --with-horizondb phase run without HORIZON_GRAPH_DATABASE_URL: the worker came
# up with no graph store while the contract test still expected the 11 graph_*
# tools, and the failure looked like catalog drift rather than a parsing bug.
#
# Node's --env-file (used by every other entry point here) parses these files as
# data, so plain assignment keeps the harness consistent with the runtime.
load_env_file() {
    local file="$1"
    local line key value
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            ''|'#'*) continue ;;
        esac
        line="${line#export }"
        key="${line%%=*}"
        [ "$key" = "$line" ] && continue
        # Keys must look like identifiers; anything else is not an assignment.
        case "$key" in
            *[!A-Za-z0-9_]*|'') continue ;;
        esac
        value="${line#*=}"
        case "$value" in
            \"*\") value="${value#\"}"; value="${value%\"}" ;;
            \'*\') value="${value#\'}"; value="${value%\'}" ;;
        esac
        export "$key=$value"
    done < "$file"
}

configure_provider_env() {
    if [ "$WITH_HORIZONDB" = "1" ]; then
        if [ -f "$HORIZONDB_ENV_FILE" ]; then
            echo "🌅 Loading standalone HorizonDB test config from $HORIZONDB_ENV_FILE"
            clear_standalone_horizondb_env
            load_env_file "$HORIZONDB_ENV_FILE"
        else
            echo "ERROR: --with-horizondb requires a standalone HorizonDB config file at $HORIZONDB_ENV_FILE."
            echo "       Copy .env.horizondb.example and duplicate required .env settings there."
            exit 1
        fi

        if [ -z "${HORIZON_DATABASE_URL:-}" ]; then
            echo "ERROR: --with-horizondb loaded $HORIZONDB_ENV_FILE, but HORIZON_DATABASE_URL is unset."
            echo "       This file must enable the HorizonDB enhanced fact store."
            exit 1
        fi
        # The model preflight below accepts a configured BYOK provider as the
        # alternative to GITHUB_TOKEN. Do not make HorizonDB require a
        # GitHub credential that the stock provider phase does not need.
        local routing
        routing="$(node "$REPO_ROOT/scripts/test-provider-plan.mjs" env horizondb)" || exit 1
        eval "$routing"
        echo "🌅 Full HorizonDB storage: CMS, orchestration, facts and graphs use HorizonDB."
    else
        local routing
        routing="$(node "$REPO_ROOT/scripts/test-provider-plan.mjs" env baseline)" || exit 1
        eval "$routing"
        echo "🧪 Provider mode: stock PostgreSQL only."
    fi
}

# Suppress duroxide Rust WARN logs in tests (AKS workers use INFO via their own env)
export RUST_LOG="${RUST_LOG:-error}"

# Baseline runs load .env. HorizonDB runs load only .env.horizondb so missing
# standalone settings fail loudly instead of being borrowed from .env.
if [ "$WITH_HORIZONDB" != "1" ]; then
    load_env_file "$ENV_FILE"
fi
configure_provider_env
if [ "$COPILOT_SDK_MODE" = "v2" ]; then
    export PILOTSWARM_COPILOT_SDK_V2=1
elif [ "$COPILOT_SDK_MODE" = "v1" ]; then
    export PILOTSWARM_COPILOT_SDK_V2=0
fi
echo "🧪 Copilot SDK mode: $(copilot_sdk_mode_label)"
export PS_TEST_MAX_WORKERS="${PS_TEST_MAX_WORKERS:-8}"
case "$PS_TEST_MAX_WORKERS" in
    ''|*[!0-9]*|0) echo "ERROR: PS_TEST_MAX_WORKERS must be a positive integer"; exit 1 ;;
esac
# HorizonDB is remote and its connects can stall under load, so its SDK file parallelism is capped at the default of eight.
# PS_TEST_HORIZONDB_MAX_WORKERS can only lower the cap; it never raises it.
if [ "$WITH_HORIZONDB" = "1" ]; then
    HORIZONDB_MAX_WORKERS_CAP=8
    if [ -n "${PS_TEST_HORIZONDB_MAX_WORKERS:-}" ]; then
        case "$PS_TEST_HORIZONDB_MAX_WORKERS" in
            ''|*[!0-9]*|0) echo "ERROR: PS_TEST_HORIZONDB_MAX_WORKERS must be a positive integer"; exit 1 ;;
        esac
        if [ "$PS_TEST_HORIZONDB_MAX_WORKERS" -lt "$HORIZONDB_MAX_WORKERS_CAP" ]; then
            HORIZONDB_MAX_WORKERS_CAP="$PS_TEST_HORIZONDB_MAX_WORKERS"
        fi
    fi
    if [ "$PS_TEST_MAX_WORKERS" -gt "$HORIZONDB_MAX_WORKERS_CAP" ]; then
        echo "🌅 HorizonDB: lowering PS_TEST_MAX_WORKERS from $PS_TEST_MAX_WORKERS to $HORIZONDB_MAX_WORKERS_CAP."
        export PS_TEST_MAX_WORKERS="$HORIZONDB_MAX_WORKERS_CAP"
    fi
fi
echo "🧪 Parallel SDK test files: $PS_TEST_MAX_WORKERS"
(cd "$REPO_ROOT" && node scripts/test-model-summary.mjs)

# ── Postgres connection headroom ─────────────────────────────────────────
#
# The suite runs many forks in parallel, and the restart-heavy files
# (chaos / reliability / fault-injection) deliberately kill and replace workers,
# so each file can hold several workers' pools at once. Measured peak on a full
# run is well past what the per-worker caps suggest — 364 live connections
# against pools that arithmetically imply ~80.
#
# Below this ceiling the failure mode is "sorry, too many clients already"
# scattered across unrelated suites, which reads as product flakiness: the
# failures land in whichever tests happened to be running, isolated re-runs
# pass, and the real cause is invisible. Fail loudly here instead.
if [ "$WITH_HORIZONDB" = "1" ]; then
    MIN_PG_MAX_CONNECTIONS="${MIN_HORIZON_MAX_CONNECTIONS:-$((PS_TEST_MAX_WORKERS * 40))}"
else
    MIN_PG_MAX_CONNECTIONS="${MIN_PG_MAX_CONNECTIONS:-1500}"
fi

check_pg_max_connections() {
    local url="${DATABASE_URL:-}"
    [ -z "$url" ] && return 0
    command -v node >/dev/null 2>&1 || return 0

    local actual
    actual="$(DB_URL="$url" node -e '
        const pg = require("pg");
        const c = new pg.Client({ connectionString: process.env.DB_URL });
        c.connect()
          .then(() => c.query("show max_connections"))
          .then((r) => { console.log(r.rows[0].max_connections); return c.end(); })
          .catch(() => { process.exit(1); });
    ' 2>/dev/null)" || {
        echo "⚠  Could not read max_connections (database unreachable?) — continuing."
        return 0
    }

    if [ -z "$actual" ] || [ "$actual" -lt "$MIN_PG_MAX_CONNECTIONS" ] 2>/dev/null; then
        echo ""
        echo "ERROR: PostgreSQL max_connections is ${actual:-unknown}, need >= $MIN_PG_MAX_CONNECTIONS."
        echo "  The parallel suite exhausts a smaller pool and fails with"
        echo "  'sorry, too many clients already' in whichever tests happen to be"
        echo "  running — which looks like flaky products, not a full connection table."
        echo ""
        echo "  Fix (test container):"
        echo "    docker exec <pg-container> psql -U postgres -c \"ALTER SYSTEM SET max_connections = $MIN_PG_MAX_CONNECTIONS;\""
        echo "    docker restart <pg-container>"
        echo ""
        echo "  Override the floor with MIN_PG_MAX_CONNECTIONS=<n> if you know what you are doing."
        exit 1
    fi
    echo "✔ PostgreSQL max_connections=$actual (>= $MIN_PG_MAX_CONNECTIONS)"
}

check_pg_max_connections

cleanup_test_state() {
    if [ "${PS_TEST_SKIP_STALE_CLEANUP:-0}" = "1" ]; then
        echo "🛡  Global stale-test cleanup disabled; each test still cleans its own isolated data."
        return 0
    fi
    echo "🧹 Cleaning stale local test state..."
    node "$REPO_ROOT/scripts/cleanup-test-schemas.js"
}

cleanup_test_state
trap cleanup_test_state EXIT

# Run
cd "$SDK_DIR"
# Two steps in one Vitest run: the files without a real model first, then the files of test/real-model-files.json, a few at
# a time, because they share one provider's token limit.
SDK_SUITE_CONFIG=(--config vitest.suite.config.js)
if [ "$HORIZONDB_ADDITIVE" = "1" ]; then
    # All provider integration tests plus reviewed SDK storage coverage. New
    # SDK files are included by default; exclusions are tracked and checked.
    selected="$(node "$REPO_ROOT/scripts/test-provider-plan.mjs" list)" || exit 1
    TARGET_FILES=()
    while IFS= read -r file; do TARGET_FILES+=("$file"); done <<< "$selected"
    echo "🧪 HorizonDB additive SDK coverage: ${#TARGET_FILES[@]} files"
    run_horizon_store_tests
    run_sdk_vitest_and_summarize "${SDK_SUITE_CONFIG[@]}" "${TARGET_FILES[@]}"
fi
TARGET_FILES=()
HORIZON_TARGET_FILES=()
if [ ${#SUITE_FILTERS[@]} -gt 0 ]; then
    for filter in "${SUITE_FILTERS[@]}"; do
        while IFS= read -r file; do
            TARGET_FILES+=("$file")
        done < <(find test/local -type f -name "*${filter}*.test.js" | sort)
        if [ "$WITH_HORIZONDB" = "1" ]; then
            while IFS= read -r file; do
                HORIZON_TARGET_FILES+=("${file#$REPO_ROOT/packages/horizon-store/}")
            done < <(find "$REPO_ROOT/packages/horizon-store/test/integration" -type f -name "*${filter}*.test.mjs" | sort)
            if horizon_embed_managed; then
                while IFS= read -r file; do
                    HORIZON_TARGET_FILES+=("${file#$REPO_ROOT/packages/horizon-store/}")
                done < <(find "$REPO_ROOT/packages/horizon-store/test/managed-live" -type f -name "*${filter}*.test.mjs" | sort)
            fi
        fi
    done

    if [ ${#TARGET_FILES[@]} -eq 0 ] && [ ${#HORIZON_TARGET_FILES[@]} -eq 0 ]; then
        echo "ERROR: no test files matched suite filter(s): ${SUITE_FILTERS[*]}"
        if [ "$WITH_HORIZONDB" != "1" ]; then
            echo "       Provider-level HorizonDB tests are matched only with --with-horizondb."
        fi
        exit 1
    fi
fi

if [ ${#HORIZON_TARGET_FILES[@]} -gt 0 ]; then
    run_horizon_store_tests "${HORIZON_TARGET_FILES[@]}"
fi

if [ ${#TARGET_FILES[@]} -gt 0 ]; then
    if [ -n "${PILOTSWARM_TEST_PHASE:-}" ]; then
        echo "🧪 SDK Vitest phase [$PILOTSWARM_TEST_PHASE]: ${PILOTSWARM_TEST_PHASE_LABEL:-provider pass}"
    fi
    run_sdk_vitest_and_summarize "${SDK_SUITE_CONFIG[@]}" "${TARGET_FILES[@]}"
elif [ ${#HORIZON_TARGET_FILES[@]} -gt 0 ]; then
    print_run_summary "" 0 ""
    exit 0
else
    run_deploy_scripts_tests
    run_mcp_server_tests
    run_sdk_unit_tests
    run_app_tests
    run_horizon_store_tests
    run_external_tests
    if [ -n "${PILOTSWARM_TEST_PHASE:-}" ]; then
        echo "🧪 SDK Vitest phase [$PILOTSWARM_TEST_PHASE]: ${PILOTSWARM_TEST_PHASE_LABEL:-provider pass}"
    fi
    run_sdk_vitest_and_summarize "${SDK_SUITE_CONFIG[@]}"
fi
