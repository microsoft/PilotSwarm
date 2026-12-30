/**
 * A small private storage that PilotSwarm gives to an extension. In this version, each ToolsSandboxProvider gets one,
 * through `init({ storage })`. It is for records and locks, not for files.
 *
 * - It belongs to one extension. There is no name of an owner in any call, and no way to the entries of another one.
 * - All Workers and portals of the deployment see the same entries.
 * - An entry can have an end. After it, the entry is not there: for get, getMany and list, and for each check and extend of a
 *   commit. Only the clock of the database counts.
 * - A call that throws `INVALID_INPUT` did nothing. After any other error, nobody knows if a commit was written: it can still come.
 *   So send the same commit with the same checks again. If the first one was written, a check fails now, and then you read.
 *
 * It is not the key-value store of duroxide, which belongs to one running program and checks no versions.
 */
import { ToolsSandboxError } from "./tools-sandbox.js";

/** 1 to 400 characters, each one from "!" to "~" of ASCII. Example: `open/7f3a`. */
export type ExtensionStorageKey = string;

/** Kept as `JSON.stringify` writes it. */
export type ExtensionStorageValue =
    | string | number | boolean | null
    | readonly ExtensionStorageValue[]
    | { readonly [name: string]: ExtensionStorageValue | undefined };

export interface ExtensionStorageEntry<Value = any> {
    readonly key: ExtensionStorageKey;
    readonly value: Value;
    /** Changes with each put, and never comes a second time for a key, also not after a delete. Compare it only for equality. */
    readonly version: string;
}

export interface ExtensionStorageCommit {
    /** What must be true. `version: null`: there is no such entry. A key that is only checked is not changed. */
    readonly check?: readonly { readonly key: ExtensionStorageKey; readonly version: string | null }[];
    /** Writes the entry, whether it is there or not. Without `expiresInMs` it has no end, also if it had one before. */
    readonly put?: readonly { readonly key: ExtensionStorageKey; readonly value: ExtensionStorageValue; readonly expiresInMs?: number }[];
    /** A key that is not there is no error. */
    readonly delete?: readonly ExtensionStorageKey[];
    /** Moves the end of an entry to `expiresInMs` from now. Its value and its version stay. If it is not there, the commit fails. */
    readonly extend?: readonly { readonly key: ExtensionStorageKey; readonly expiresInMs: number }[];
}

export type ExtensionStorageCommitResult =
    /** Everything is written. `version` is the new version of each entry in `put`; null when there was none. */
    | { readonly ok: true; readonly version: string | null }
    /** Nothing is written. `failed` names each key whose check did not hold, or that was not there for `extend`. */
    | { readonly ok: false; readonly failed: readonly ExtensionStorageKey[] };

export interface ExtensionStorage {
    get<Value = any>(key: ExtensionStorageKey): Promise<ExtensionStorageEntry<Value> | null>;
    /** The entries that are there, in the order of their keys. Up to 100 keys. */
    getMany<Value = any>(keys: readonly ExtensionStorageKey[]): Promise<readonly ExtensionStorageEntry<Value>[]>;
    /**
     * The entries whose key begins with `prefix`, in the order of their keys. `after`: only keys behind this one. `limit`: 1 to
     * 1,000, and 100 without it. Fewer entries than `limit` mean that there are no more.
     */
    list<Value = any>(prefix: string, options?: { readonly after?: ExtensionStorageKey; readonly limit?: number }): Promise<readonly ExtensionStorageEntry<Value>[]>;
    /**
     * Everything or nothing, in one short transaction. Each key comes at most once in `put`, `delete` and `extend` together, and at
     * most once in `check`. Up to 100 keys in all. A value has up to 2 MiB of JSON, and all values of a commit up to 8 MiB.
     *
     * A lock is an entry with an end. Take it: `check` null and `put` with `expiresInMs`. Keep it: `check` its version and `extend`.
     * Work under it: `check` its version in each commit, next to the other changes. Two commits that only check or extend the same
     * lock never fail because of each other.
     */
    commit(change: ExtensionStorageCommit): Promise<ExtensionStorageCommitResult>;
}

// ─── What all implementations share ──────────────────────────────────────────

const MAX_KEYS = 100;
const MAX_LIST = 1_000;
const MAX_VALUE_BYTES = 2 * 1024 * 1024;
const MAX_COMMIT_BYTES = 8 * 1024 * 1024;
const MAX_EXPIRES_MS = 10 * 365 * 24 * 3_600_000;
const KEY = /^[!-~]{1,400}$/;

/** @internal A commit whose form is right. The values are JSON. */
export interface PreparedExtensionStorageCommit {
    readonly check: readonly { readonly key: string; readonly version: string | null }[];
    readonly put: readonly { readonly key: string; readonly json: string; readonly expiresInMs: number | null }[];
    readonly delete: readonly string[];
    readonly extend: readonly { readonly key: string; readonly expiresInMs: number }[];
}

/** @internal What a database does for one extension. The keys are right, and the values are JSON. */
export interface ExtensionStorageBackend {
    read(keys: readonly string[]): Promise<readonly { key: string; json: string; version: string }[]>;
    list(prefix: string, after: string | null, limit: number): Promise<readonly { key: string; json: string; version: string }[]>;
    commit(change: PreparedExtensionStorageCommit): Promise<ExtensionStorageCommitResult>;
}

function invalid(message: string): ToolsSandboxError {
    return new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message: `Extension storage: ${message}` });
}

function checkKey(key: unknown): string {
    if (typeof key !== "string" || !KEY.test(key)) throw invalid("a key has 1 to 400 visible ASCII characters, without a space.");
    return key;
}

function checkExpiry(ms: unknown): number {
    if (!Number.isInteger(ms) || (ms as number) < 1 || (ms as number) > MAX_EXPIRES_MS) throw invalid("expiresInMs is a whole number of milliseconds, from 1 to ten years.");
    return ms as number;
}

function items(list: unknown, name: string): readonly any[] {
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw invalid(`${name} is a list.`);
    return list;
}

/** A wrong name must not turn a commit with a check into one without it, or a lock into an entry without an end. */
function only(value: unknown, names: readonly string[], what: string): any {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(`${what} is an object.`);
    const wrong = Object.keys(value).find((name) => !names.includes(name));
    if (wrong !== undefined) throw invalid(`${what} has no field "${wrong}". It has: ${names.join(", ")}.`);
    return value;
}

function toJson(key: string, value: unknown): string {
    let json: string | undefined;
    try {
        json = JSON.stringify(value);
    } catch {
        json = undefined;
    }
    if (json === undefined) throw invalid(`the value of "${key}" is not JSON.`);
    if (Buffer.byteLength(json, "utf8") > MAX_VALUE_BYTES) throw invalid(`the value of "${key}" has more than 2 MiB of JSON.`);
    return json;
}

function prepare(change: ExtensionStorageCommit): PreparedExtensionStorageCommit {
    only(change, ["check", "put", "delete", "extend"], "a commit");
    const prepared = {
        check: items(change.check, "check").map((item) => {
            only(item, ["key", "version"], "an item of check");
            if (item.version !== null && typeof item.version !== "string") throw invalid("the version of a check is a string or null.");
            return { key: checkKey(item.key), version: item.version as string | null };
        }),
        put: items(change.put, "put").map((item) => {
            const key = checkKey(only(item, ["key", "value", "expiresInMs"], "an item of put").key);
            return { key, json: toJson(key, item.value), expiresInMs: item.expiresInMs === undefined ? null : checkExpiry(item.expiresInMs) };
        }),
        delete: items(change.delete, "delete").map(checkKey),
        extend: items(change.extend, "extend").map((item) => ({ key: checkKey(only(item, ["key", "expiresInMs"], "an item of extend").key), expiresInMs: checkExpiry(item.expiresInMs) })),
    };
    const checked = prepared.check.map(({ key }) => key);
    const changed = [...prepared.put.map(({ key }) => key), ...prepared.delete, ...prepared.extend.map(({ key }) => key)];
    if (new Set(checked).size !== checked.length) throw invalid("a key is twice in check.");
    if (new Set(changed).size !== changed.length) throw invalid("a key is twice in put, delete and extend.");
    if (new Set([...checked, ...changed]).size > MAX_KEYS) throw invalid(`a commit has at most ${MAX_KEYS} keys.`);
    if (prepared.put.reduce((sum, { json }) => sum + Buffer.byteLength(json, "utf8"), 0) > MAX_COMMIT_BYTES) throw invalid("the values of a commit have more than 8 MiB of JSON.");
    return prepared;
}

/** @internal The storage of one extension, over a database. */
export function createExtensionStorage(backend: ExtensionStorageBackend): ExtensionStorage {
    const entry = ({ key, json, version }: { key: string; json: string; version: string }) => Object.freeze({ key, value: JSON.parse(json), version });
    const read = async (keys: readonly string[]) => {
        const wanted = [...new Set(keys.map(checkKey))];
        if (wanted.length > MAX_KEYS) throw invalid(`getMany takes at most ${MAX_KEYS} keys.`);
        return wanted.length === 0 ? [] : (await backend.read(wanted)).map(entry);
    };
    return Object.freeze<ExtensionStorage>({
        get: async (key) => (await read([key]))[0] ?? null,
        getMany: async (keys) => await read(items(keys, "keys")),
        list: async (prefix, options = {}) => {
            const { after, limit = 100 } = only(options, ["after", "limit"], "the second argument of list");
            if (prefix !== "") checkKey(prefix);
            if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw invalid(`limit is a whole number from 1 to ${MAX_LIST}.`);
            return (await backend.list(prefix, after === undefined ? null : checkKey(after), limit)).map(entry);
        },
        commit: async (change) => await backend.commit(prepare(change)),
    });
}
