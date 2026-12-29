---
name: datafn-checklist
description: "Use this checklist when writing or reviewing reads, saves, or rate limiting in apps that use DataFn."
---

<!-- Generated from datafn/checklist.md. Edit the source, then regenerate. -->

# DataFn checklist

Use this checklist when writing or reviewing reads, saves, or rate limiting in apps that use DataFn.

- **Independent reads on the same path sent separately.** Pass queries as one array to `client.query` when batching preserves their results. Read the results in the same order. Keep ready local reads separate from server reads. During hydration, keep reads that need pending local edits as single queries, since server batches skip the local overlay.
  Look for adjacent calls or `Promise.all` wrapping separate calls, and check that batching preserves any local data those reads need. [Batch queries](https://github.com/21nCo/superfunctions/blob/dev/datafn/docs/content/docs/documentation/client/queries.mdx#batch-queries)
- **One query per list row.** Fetch related data for the page together, index it by ID, and pass it to the rows.
  Look for a query or query signal inside a list loop or row component. Use `expectRequests` to check that the number of requests for a page stays fixed as its row count grows.
  [Request budgets](https://github.com/21nCo/superfunctions/blob/dev/datafn/client/README.md#request-budgets-in-tests)
- **A write per keystroke.** With local storage, `sync.offlinability: true`, and a hydrated, ready resource, give each debounced `merge`, `relate`, or `modifyRelation` a stable `debounceKey` for that edit target and a `debounceMs` window. Otherwise, debounce the input in the app or save on submit.
  A later payload for the same relation replaces the earlier payload. Use separate keys for independent relation edits, such as changes to different join rows.
  Look for mutation calls in input handlers, missing storage or offlinability, keys that change with the input value, or one key shared by independent edits to the same relation.
  [Debouncing](https://github.com/21nCo/superfunctions/blob/dev/datafn/docs/content/docs/documentation/advanced/debouncing.mdx)
- **A failed save looks successful.** Await the mutation and handle thrown errors and returned `ok: false` results, checking each result in a batch. Treat `ok: true` from a locally queued write as pending until the server confirms that write. Subscribe to `sync_failed` events for the `push` phase and to `mutation_rejected` events. Keep pending and failed edits recoverable until the server confirms each save.
  Look for unawaited save calls, empty catches, unchecked results or batch entries, missing sync error handlers, and drafts cleared before server confirmation. The sharing example reports `FORBIDDEN` when a reader tries to save.
  [Sharing example](https://github.com/21nCo/superfunctions/blob/dev/datafn/examples/sharing-app/README.md#walkthrough)
- **A page asks for more rows than the server allows.** Set `limit` at or below the server's `limits.maxLimit` (default 100) and paginate larger reads.
  Compare query limits with server config, including calls made by background jobs.
  [Payload limits](https://github.com/21nCo/superfunctions/blob/dev/datafn/docs/content/docs/documentation/security/payload-limits.mdx)
- **Visitors share one rate-limit bucket.** Where rate limiting is enabled, use a distinct, stable client identity from trusted request context in `rateLimit.keyExtractor` if the default namespace is shared.
  Look for constant keys or visitors falling back to `anonymous`, and check that two distinct visitors get different keys.
  [Rate limiting](https://github.com/21nCo/superfunctions/blob/dev/datafn/docs/content/docs/documentation/server/rate-limiting.mdx#custom-key-extractor)
