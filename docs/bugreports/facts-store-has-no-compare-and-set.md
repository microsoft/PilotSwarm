# Gap: the facts store has no compare-and-set, so shared tool state is last-writer-wins

**Status:** FIXED in source 2026-12-25 (unreleased) — see [Resolution](#resolution)
**Filed:** 2026-09-02
**Component:** `pilotswarm-sdk` facts store (`storeFact`) and the tool facts accessor (`invocation.facts`, 0.5.57)
**Affected versions:** 0.5.57 through 0.8.28
**Severity:** Medium. Any tool that keeps a shared document under `tools/` can lose a write without noticing.

## Symptom

Two sessions call the same worker tool at the same moment. Each one reads a
shared document with `invocation.facts.read(key, { scope: "shared" })`, adds
its own entry, and writes the whole document back with `store`. Both writes
succeed. One entry is gone.

```
session A: read {}          → write { a: … }
session B: read {}          → write { b: … }
result:                       { b: … }        a is lost, nobody is told
```

Nothing in the API can prevent this today:

- `storeFact` is an unconditional upsert. There is no `ifMatch`, no
  insert-if-absent, and no returned revision.
- `FactRecord` already carries `etag`, and `setFactsCrawled` already does an
  etag compare-and-set for the crawl flag, so the plumbing exists on the read
  side and for one privileged write. It is not exposed for ordinary writes.
- The accessor's `read` returns only the value, so a caller cannot even see
  the revision it read.

The 0.5.57 proposal for the accessor documents the workaround ("re-read after
write and adopt whatever the store holds") and lists conditional writes as out
of scope. That workaround is fine for a binding that is idempotent on its
content. It is not fine for a registry where two different entries must both
survive.

## Workaround in use

Stamp every write with a fresh id, write, read back, and compare:

```
1. doc.writeId = randomUUID()
2. facts.store(key, doc, { scope: "shared" })
3. back = facts.read(key, { scope: "shared" })
4. back.writeId !== doc.writeId  →  report a conflict to the caller and stop
```

This detects a lost update most of the time. It cannot detect the interleaving
where the competing write lands between steps 3 and the caller's next action,
and it costs an extra round trip on every write.

## Proposal

Add conditional writes to the store and surface them through the accessor:

```ts
// facts store
storeFact(input: StoreFactInput & { ifMatch?: number | null }): Promise<StoredFactResult & { rev: number }>
//   ifMatch: null      → insert only; CONFLICT when the key exists
//   ifMatch: <etag>    → replace only when the stored etag matches; CONFLICT otherwise
//   ifMatch: undefined → today's unconditional upsert

// tool facts accessor
read(key, opts):  Promise<{ value: unknown; rev: number } | null>   // or a readWithRev()
store(key, value, opts & { ifMatch?: number | null }): Promise<{ rev: number }>
```

A `CONFLICT` should be a typed error (the canvas KV chokepoint already has a
`CONFLICT` code and an `ifMatch` on its write ops; the same shape would do).

Keeping `read` returning the bare value and adding `readWithRev` would avoid
breaking 0.5.57 callers.

## Acceptance

- `store(key, v, { ifMatch: null })` from two sessions: exactly one succeeds,
  the other gets `CONFLICT`.
- `store(key, v2, { ifMatch: rev })` after another writer bumped the row gets
  `CONFLICT` and leaves the row untouched.
- Unconditional `store` keeps today's behaviour.
- Unit test with two interleaved writers against the same key.

## Resolution

Fixed in source after 0.8.28 (unreleased), as a separate method rather than an
option on `storeFact`, so a caller that has no etag can never fall through to an
unconditional write:

- `FactStore.storeFactIf({ ...fact, ifMatch })` returns
  `{ key, shared, stored, etag }`. `ifMatch` is required: the etag the caller read
  (`FactRecord.etag`) or got back from its last conditional write, or `null` for
  "only while the key has no live row". A mismatch is not an error: it returns
  `stored: false` with the current etag (`null` when there is no live row) and
  writes nothing. A landed write always moves the etag, also when the value is
  unchanged. A tombstone counts as no row and reviving it continues its etag.
  The method is optional on the interface; `PgFactStore` and
  `HorizonDBFactStore` implement it, `WebFactStore` does not, and
  `supportsConditionalStore(store)` tells them apart.
- The comparison and the write are one SQL statement: facts migration `0013`
  (`facts_store_fact_if`) and Horizon migration `0015` (`facts_store_if`).
- The tools facts accessor adds `readEntry(key, opts)` (the value with its etag;
  this proposal's `readWithRev`) and `storeIf(key, value, ifMatch, opts)` in the
  same three scopes as `store`. `storeIf` throws a `TypeError` for any other
  `ifMatch`, `undefined` included, and `FactsConditionalUnsupportedError`
  (`code: "FACTS_CONDITIONAL_UNSUPPORTED"`) on a store without the method.
- Unconditional `store` and `storeFact` keep today's behaviour.

Acceptance, as tested:

| Acceptance item | Test |
|---|---|
| `ifMatch: null` from two writers: exactly one succeeds | `packages/sdk/test/local/facts-conditional-store.test.js`, "of two writers that read no row…", and eight concurrent creators on separate pools; Horizon `base-facts.test.mjs` B9 |
| `ifMatch: rev` after another writer bumped the row: refused, row untouched | the same file, "of two writers that read one etag…", and eight concurrent writers; Horizon B8 |
| Unconditional `store` keeps today's behaviour | the existing facts suites, unchanged; an unchanged plain upsert still keeps its etag (`facts-conditional-store.test.js`, etag rules) |
| Unit test with two interleaved writers on one key | `packages/sdk/test/unit/tool-facts-accessor.test.mjs` |
