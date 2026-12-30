/**
 * The folders of a test in a sandbox. folderOf() gives the module of the pass the path behind the reference of a folder.
 * A folder provider without sandbox support (roots of a Worker, a fake) gets it here.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

const paths = new Map();
/** The path of a folder that addSandboxSupport() described, or undefined: { path, readOnly, ownerId }. */
export const folderOf = (sourceRef) => paths.get(sourceRef);

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

/** The folder of a mirror whose objects a clone uses (git clone --reference), or undefined. */
async function sharedObjectsOf(checkout) {
    const objects = join(checkout, ".git", "objects");
    const [line] = (await readFile(join(objects, "info", "alternates"), "utf8").catch(() => "")).split("\n");
    return line ? resolve(objects, line) : undefined;
}

const supported = new WeakSet();

export function addSandboxSupport(provider) {
    if (!provider || typeof provider !== "object" || supported.has(provider) || !Object.isExtensible(provider)) return;
    supported.add(provider);
    const attached = new Map();
    /** The answer for a folder that could not be attached the last time. A sandbox does not get it either. */
    const refused = new Map();
    /** path -> how often the folder was missing. One that was made again gets a new reference: a pod keeps the mount of the old one. */
    const remade = new Map();
    const { ensureAttached, describeForSandbox } = provider;
    provider.ensureAttached = async function attachAndRemember(request) {
        const result = await ensureAttached.call(this, request);
        const key = `${request.workspace.root}\0${request.workspace.folder ?? ""}`;
        if (result?.ok) attached.set(key, result.path);
        if (result && !result.ok) refused.set(key, result); else refused.delete(key);
        // A simple provider gives the path also when the folder is missing: PilotSwarm looks for it after this answer.
        if (result?.code === "WORKSPACE_FOLDER_MISSING" || (result?.ok && result.path && !existsSync(result.path))) remade.set(key, (remade.get(key) ?? 0) + 1);
        return result;
    };
    const pathOf = async ({ root, folder = "" }) => attached.get(`${root}\0${folder}`)
        ?? (await provider.listRoots()).filter((entry) => entry.name === root).map((entry) => join(entry.path, folder))[0];
    const remember = (sourceRef, path, readOnly, owner) => paths.set(sourceRef, { path, readOnly, ownerId: `${owner.provider}:${owner.subject}` });

    provider.describeForSandbox = describeForSandbox ? async function describeAndRemember(request) {
        const result = await describeForSandbox.call(this, request);
        const { workspace, defaults } = request.target;
        const folders = (result?.ok && result.workspace?.folders) || [];
        const { folder: workingName, relativePath = "" } = result?.workspace?.workingDirectory ?? {};
        let checkout;
        for (const { name, sourceRef, readOnly } of folders) {
            const isWorking = name === workingName;
            const spec = (isWorking && (workspace ?? defaults?.workingFolder)) || workspace?.extra?.[name] || defaults?.extra?.find((extra) => extra.name === name);
            let path = spec && await pathOf(spec);
            // The working folder can lie inside the folder that the sandbox gets.
            if (isWorking && path && relativePath && path.endsWith(sep + relativePath)) path = path.slice(0, -relativePath.length - 1);
            if (isWorking) checkout = path;
            if (path) remember(sourceRef, path, readOnly, request.owner);
        }
        // The example provider for repositories adds the objects of the mirror. No setting of the session names this folder.
        const objects = folders.find(({ name }) => name.startsWith("git-objects-"));
        const path = objects && checkout && await sharedObjectsOf(checkout);
        if (path) remember(objects.sourceRef, path, true, request.owner);
        return result;
    } : async ({ owner, target }) => {
        const { workspace, defaults } = target;
        const wanted = [];
        const add = (name, spec) => wanted.push({ name, root: spec.root, folder: spec.folder, readOnly: Boolean(spec.readOnly), required: spec.required !== false });
        if (workspace) add("work", { ...workspace, required: true });
        else if (defaults?.workingFolder) add(defaults.workingFolder.name ?? "work", defaults.workingFolder);
        for (const [name, extra] of Object.entries(workspace?.extra ?? {})) add(name, extra);
        for (const extra of defaults?.extra ?? []) if (!wanted.some(({ name }) => name === extra.name)) add(extra.name, extra);

        const folders = [];
        for (const { name, root, folder, readOnly, required } of wanted) {
            const no = refused.get(`${root}\0${folder ?? ""}`);
            if (no && required) return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: no.message, retryable: true };
            const path = no ? undefined : await pathOf({ root, folder });
            if (!path && !required) continue;
            if (!path) return { ok: false, code: "WORKSPACE_NOT_FOUND", message: `workspace root "${root}" is not known to this provider`, retryable: false };
            const again = remade.get(`${root}\0${folder ?? ""}`);
            const sourceRef = `place-${hash(again ? [path, again] : path)}`;
            remember(sourceRef, path, readOnly, owner);
            folders.push({ name, sourceRef, checkoutRef: null, readOnly, required });
        }
        if (folders.length === 0) return { ok: true, workspace: null };
        const revision = `place-${hash(folders)}`;
        return { ok: true, workspace: { workspaceRef: revision, revision, folders, workingDirectory: { folder: folders[0].name, relativePath: "" } } };
    };
}
