#!/usr/bin/env node
// The AppHost's `repo-service` resource: the session-workspaces repo service
// from packages/sdk/examples/repo-workspaces, laid out like
// scripts/local-pilotswarm.sh lays out its folders. It runs git as the
// current user: the example's default (uid 1000 through setpriv) is for the
// release environment's repo pod, and Windows has no setpriv.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRepoService, idleCloneMsFromEnv } from "../../packages/sdk/examples/repo-workspaces/repo-service.mjs";

const example = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../packages/sdk/examples/repo-workspaces");
const ws = process.env.PS_WORKSPACES_DIR;
if (!ws) throw new Error("PS_WORKSPACES_DIR is required");

// The roots, each with the marker the workers' providers check.
for (const folder of ["a/sessions", "shared", "home/users", ".repo-service"]) fs.mkdirSync(path.join(ws, folder), { recursive: true });
for (const root of ["a", "shared", "home"]) fs.writeFileSync(path.join(ws, root, ".pilotswarm-export"), "");
// The shared starter files, replaced at every start.
fs.cpSync(path.join(example, "seed", "shared"), path.join(ws, "shared"), { recursive: true, force: true });

const service = createRepoService({
    root: path.join(ws, "a"),
    rootName: "a",
    repos: JSON.parse(process.env.REPO_SERVICE_REPOS || "{}"),
    stateFile: path.join(ws, ".repo-service", "state.json"),
    // git runs the helper through sh: forward slashes survive it on Windows.
    credentialHelper: `!node "${path.join(example, "credential-helper.mjs").replaceAll("\\", "/")}"`,
    publicUrl: process.env.REPO_SERVICE_PUBLIC_URL || undefined,
    idleCloneMs: idleCloneMsFromEnv(process.env.REPO_SERVICE_IDLE_CLONE_HOURS),
});
console.log(`[repo-service] mirroring ${Object.keys(JSON.parse(process.env.REPO_SERVICE_REPOS || "{}")).join(", ") || "no repos"}...`);
await service.prepare();
const url = await service.listen(Number(process.env.REPO_SERVICE_PORT || 8080), "127.0.0.1");
service.startRefresh(300_000);
service.startIdleCleanup();
console.log(`[repo-service] listening at ${url}`);
