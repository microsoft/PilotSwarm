/**
 * Whether this machine can run the real script sandbox (Linux, unprivileged user namespaces, Landlock). Returns false
 * when it can, or the reason to skip a test that needs it. Tests that need the real sandbox skip with that reason;
 * the product itself never runs a script unsandboxed (it refuses with IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE).
 */
import fs from "node:fs";
import { spawnSync } from "node:child_process";

export function realSandboxSkip() {
    if (process.platform !== "linux") return "Linux only";
    if (!["x64", "arm64"].includes(process.arch)) return `no seccomp filter for ${process.arch}`;
    const unshare = ["/usr/bin/unshare", "/bin/unshare"].find(file => fs.existsSync(file));
    const setpriv = ["/usr/bin/setpriv", "/bin/setpriv"].find(file => fs.existsSync(file));
    if (!unshare || !setpriv) return "unshare or setpriv is not installed";
    const ran = spawnSync(unshare, ["--net", "--map-root-user", setpriv, "--no-new-privs", "--landlock-access", "fs",
        "--landlock-rule", "path-beneath:execute,read-file,read-dir:/usr", "/usr/bin/true"], { timeout: 10000 });
    if (ran.status !== 0) return "unprivileged user namespaces or Landlock are unavailable";
    return false;
}
