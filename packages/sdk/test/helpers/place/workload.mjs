/**
 * The place pass brings its own workload: a command that runs until the test ends it, without a network. A sandbox does not
 * reach a web service of the test, so the two talk through files in the temporary folder, which both see (sharedFolder
 * in place-pass-files.json). The plugin gives this module to those files instead of ../native-tool-workload.mjs, which has the
 * same exports.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The command counts in one file until the other one is there. */
export async function createNativeToolWorkload() {
    const marker = join(process.env.PS_TEST_PLACE_FOLDER, `pstc${randomUUID().replaceAll("-", "")}`);
    const [beat, end] = [`${marker}.beat`, `${marker}.end`];
    const read = () => { try { return readFileSync(beat, "utf8"); } catch { return ""; } };
    let last = "", changedAt = 0, isRequested;
    const requested = new Promise((resolve) => { isRequested = resolve; });
    return {
        url: null,
        command: `n=0; until [ -e ${end} ]; do n=$((n+1)); echo $n > ${beat}; sleep 0.2; done; echo Test workload completed`,
        requested,
        hasRequest() {
            if (!read()) return false;
            isRequested();
            return true;
        },
        // A shared file system can show a change late, so a pause of three seconds is the end.
        alive() {
            const now = read();
            if (now && now !== last) { last = now; changedAt = Date.now(); }
            return !existsSync(end) && Date.now() - changedAt < 3_000;
        },
        async close() { writeFileSync(end, ""); },
    };
}
