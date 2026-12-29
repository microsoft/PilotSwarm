/**
 * The place pass: the test files run once more with a tool sandbox as the place of every session that names none.
 *
 *   PS_TEST_PLACE=<profile>           turns it on
 *   PS_TEST_SANDBOX_MODULE=<file>     exports createToolsSandboxProvider({ profileId, folderOf }); default: ./stand-in.mjs
 *   PS_TEST_PLACE_START_MS=<number>   the first start of a sandbox of the stand-in takes this long, as a real one does
 *
 * The provider may have four more methods: ready() runs before the first test of a file that uses PilotSwarm, startOfTest()
 * before each test and its hooks, endOfTest() after them, and shutdownAll() at the end of the file.
 *
 * No test changes, and nothing in src/. This plugin adds one line to the modules below when a test loads them. The line
 * hands the class to the setup file, which changes it (setup.mjs). So a test that mocks a module still works, and a test
 * that loads none of them pays nothing.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CLASSES = { worker: "PilotSwarmWorker", client: "PilotSwarmClient", "management-client": "PilotSwarmManagementClient", cms: "PgSessionCatalog" };
const MODULE = /\/packages\/sdk\/(?:src|dist)\/([a-z-]+)\.(?:ts|js)$/;

/** The line that hands the class of a module to the setup file, or null for every other module. */
export function handOver(id) {
    const name = CLASSES[id.split("?")[0].match(MODULE)?.[1]];
    return name ? `\n;globalThis.__psTestPlace?.adapt(${JSON.stringify(name)}, ${name});` : null;
}

export const placeProfile = process.env.PS_TEST_PLACE || null;

export function placePass() {
    if (!placeProfile) return { plugins: [], setupFiles: [], exclude: [] };
    const { ownPlace, continuedSandboxes, sharedFolder, workerOnly } = JSON.parse(readFileSync(new URL("../../place-pass-files.json", import.meta.url), "utf8"));
    const gone = [...continuedSandboxes, ...sharedFolder, ...Object.keys(workerOnly)].filter((file) => !existsSync(new URL(`../../../${file}`, import.meta.url)));
    if (gone.length) throw new Error(`test/place-pass-files.json names files that do not exist: ${gone.join(", ")}`);
    return {
        exclude: [...ownPlace, ...Object.keys(workerOnly).filter((file) => typeof workerOnly[file] === "string")],
        setupFiles: ["./test/helpers/place/setup.mjs"],
        plugins: [{
            // Before Vite finds the file itself.
            name: "pilotswarm-test-place-workload",
            enforce: "pre",
            resolveId: (source, importer) => (source.endsWith("/native-tool-workload.mjs") && sharedFolder.some((file) => importer?.split("?")[0].endsWith(`/${file}`))
                ? fileURLToPath(new URL("./workload.mjs", import.meta.url)) : null),
        }, {
            name: "pilotswarm-test-place",
            enforce: "post",
            transform(code, id) {
                const line = handOver(id);
                return line ? { code: code + line, map: null } : undefined;
            },
        }],
    };
}
