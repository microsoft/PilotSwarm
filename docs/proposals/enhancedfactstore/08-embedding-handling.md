# Embedding Handling

This note is the canonical EnhancedFactStore embedding-state design. It supersedes older proposal text that described `content_hash`, `last_embedded_hash`, `embedded_at`, `last_embed_error_at`, `embed_retry_at`, or `contentHash` crawl receipts.

## Minimal Facts State

The facts table keeps embedding and graph-crawl state intentionally small:

| Column | Owner | Meaning |
|---|---|---|
| `last_crawled_at` | Generic crawler bookkeeping | `NULL` means the fact is pending consumption by an external crawler. Crawler paths modify it: the write trigger resets it on content change, and `facts_mark_crawled` stamps it. |
| `embedding` | Embedder | Stored vector. `NULL` means no current vector is available. |
| `embedding_model` | Embedder | Model/deployment that produced `embedding`. Rows with another model are pending for the configured model. |
| `last_embed_error` | Embedder | `NULL` = eligible/healthy, `-1` = internal single-row retry marker, `> 0` = terminal row failure. |
| `search_text` | Database | Generated lexical text: `key || E'\n' || value::text`. |

The final enhanced facts schema does not store content hashes or embedding timestamps. Content changes clear derived state instead of comparing hashes later.

## Content Updates

The facts write trigger watches `key` and `value`. When either changes, it resets derived state:

```sql
last_crawled_at = NULL,
embedding = NULL,
embedding_model = NULL,
last_embed_error = NULL
```

This is enough to requeue the fact for both crawling and embedding. Metadata-only writes should not reset derived state.

## Crawl Ownership

`last_crawled_at` is crawler state only; it is not graph-specific.

Allowed writers:

- The write trigger resets `last_crawled_at = NULL` on fact content changes.
- `facts_mark_crawled` stamps `last_crawled_at = now()` after a crawler consumes the fact.

The embedder never reads or writes `last_crawled_at`. Embedding failures must not mark facts crawled. A crawler can decide whether and how to handle facts whose embedding failed, but that is crawler policy, not embedder policy.

The crawl API uses scope-key receipts only:

```ts
readUncrawledFacts(opts): Promise<{ count: number; facts: FactRecord[] }>
markFactsCrawled(stamps: { scopeKey: string }[]): Promise<{ marked: number; skipped: number }>
```

A skipped mark means the fact is already marked or no longer exists.

## Embedding State

A fact is eligible for normal batch embedding when:

```sql
last_embed_error IS NULL
AND (
  embedding IS NULL
  OR embedding_model IS DISTINCT FROM <configured model>
)
```

`last_embed_error` carries the row's embedding state. Migration 0015 adds two retry-lane columns, `embed_attempts` and `embed_retry_after`, which the write trigger also clears on a content change:

| Value | Meaning | Visibility |
|---|---|---|
| `NULL` | Healthy/eligible. If `embedding` is missing or model-mismatched, the batch loop may embed it. | Normal state. |
| `-1` | Retry lane: the row kept failing at the head of a batch. It is retried alone after `embed_retry_after`, with no attempt limit. | Counted as `retryQueued` by `embedderStatus()`. |
| `> 0` | Terminal single-row embedding failure (a row class code). | Counted under `failed` by `embedderStatus()`; `requeueEmbedFailures` puts it back. |

Error codes and their class (`embed_error_class`):

| Code | Label | Class |
|---:|---|---|
| `1001` | `input_too_large` | row |
| `1400` | `provider_bad_request` | row |
| `1401` | `provider_authentication_failed` | endpoint |
| `1403` | `provider_authorization_failed` | endpoint |
| `1404` | `embedding_model_unavailable` | endpoint |
| `1429` | `provider_rate_limited` | endpoint |
| `1500` | `provider_server_error` | ambiguous |
| `1599` | `provider_transport_error` | endpoint |
| `1901` | `provider_malformed_response` | ambiguous |
| `9999` | `unknown_embedding_error` | ambiguous |

The HTTP status decides the code. A 413 is `1001`, and body patterns only refine a 400 or 422 into `1001`, so a 429 whose body mentions a token limit stays `1429`. A missing status, 0 or 408 is `1599`.

- **endpoint**: the endpoint, not the fact, is the problem. Both loops pause until `paused_until` (the provider's `Retry-After`, else an exponential backoff from 5 seconds to 15 minutes) and the rows are not touched.
- **ambiguous**: the batch loop pauses briefly and halves its batch limit (each success doubles it back, up to the configured batch). A batch of one that fails 3 times in a row on the same head fact moves that fact to the retry lane. The retry lane backs off per fact from 30 seconds to 1 hour.
- **row**: terminal only once the fact is embedded alone; a larger batch is halved first.

Only rows that can never embed are marked without a call: empty input (`1400`) and input over 8000 characters (`1001`).

Failure diagnostics filter on `last_embed_error > 0`; they must exclude the `-1` retry lane.

## Durable Embedder Shape

The embedder is two pg_durable loops per schema, labelled `hz-embed-batch-cron:<schema>` and `hz-embed-retry-cron:<schema>`:

1. **Batch loop**: embeds ordinary pending rows in array batches, up to the current batch limit.
2. **Retry loop**: embeds one `last_embed_error = -1` row whose `embed_retry_after` has passed.

They share the singleton `embedder_state` row: the endpoint pause, the batch limit, the head-failure tracking, one in-flight marker per lane, the last error and the fingerprint of the workflow version and config the loops were started with.

### Each pass

```text
sleep(interval)
prepare(lane):
  if this lane's in-flight marker is older than timeout + 15 s:
    the previous HTTP step raised (network error, timeout): record 1599
  if paused: no request
  select the lane's window; mark empty/oversized rows; set the in-flight marker
if a request was prepared:
  POST it (df.http)
  apply(lane, response):
    clear the in-flight marker
    if the response has one vector per input: store them, record success
    else: classify and record the failure (see the classes above)
```

The loop runs with `continue_on_failure` where `df.loop(text, text, boolean)` exists, and `df.sleep` stays first so a failed step cannot spin. On boot a worker with `HORIZON_EMBED_*` compares the stored fingerprint with its own and restarts both loops only when the workflow version or config differs, or a loop is not running.
Both loops use `updated_at` only as an in-flight write guard:

```sql
WHERE f.id = selected.id
  AND f.updated_at IS NOT DISTINCT FROM selected.updated_at
```

`updated_at` is not an embedding-state column. It just prevents an old HTTP response from writing onto a row edited after selection.

## Search Text

Lexical search uses the same broad content source as embeddings:

```sql
coalesce(key, '') || E'\n' || coalesce(value::text, '')
```

This matches the public `store_fact` contract: `value` can be any JSON-serializable shape, not only objects with `name`, `description`, `text`, `body`, or `subject` fields.

## Model Rotation

Model rotation is handled by `embedding_model` only. A row whose `embedding_model` differs from the configured model is pending for the batch loop and invisible to semantic search for that model. No retry-model column is needed.

Changing vector dimension still requires a schema migration because the `vector(N)` column type changes.
