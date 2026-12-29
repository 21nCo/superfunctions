---
name: datafn-checklist
description: "Use this checklist when writing or reviewing reads, saves, or rate limiting in apps that use DataFn."
---

<!-- Generated from datafn/checklist.md. Edit the source, then regenerate. -->

# DataFn checklist

Use this checklist when writing or reviewing reads, saves, or rate limiting in apps that use DataFn.

- **Independent reads on the same path sent separately.** Pass those queries as one array to `client.query` and read the results in the same order. Keep reads of ready local data separate from server reads, since a mixed batch goes to the server and can miss pending local edits.
  Look for adjacent calls or `Promise.all` wrapping separate calls, and check that each batch uses one execution path. [Batch queries](https://github.com/21nCo/superfunctions/blob/dev/datafn/docs/content/docs/documentation/client/queries.mdx#batch-queries)
- **One query per list row.** Fetch related data for the page together, index it by ID, and pass it to the rows.
  Look for a query or query signal inside a list loop or row component. Use `expectRequests` to check that the number of requests for a page stays fixed as its row count grows.
  [Request budgets](https://github.com/21nCo/superfunctions/blob/dev/datafn/client/README.md#request-budgets-in-tests)
- **A write per keystroke.** With local storage, `sync.offlinability: true`, and a hydrated, ready resource, give each debounced `merge`, `relate`, or `modifyRelation` a stable `debounceKey` for that edit target and a `debounceMs` window. Otherwise, debounce the input in the app or save on submit.
  Look for mutation calls in input handlers, missing storage or offlinability, keys that change with the input value, or one key shared by unrelated edits.
  [Debouncing](https://github.com/21nCo/superfunctions/blob/dev/datafn/docs/content/docs/documentation/advanced/debouncing.mdx)
- **A failed save looks successful.** Await the mutation and handle both thrown errors and a returned `ok: false` before showing success or clearing the draft. Keep the draft available for retry.
  Look for unawaited save calls, empty catches, unchecked mutation results, or drafts cleared before a successful save. The sharing example reports `FORBIDDEN` when a reader tries to save.
  [Sharing example](https://github.com/21nCo/superfunctions/blob/dev/datafn/examples/sharing-app/README.md#walkthrough)
- **A page asks for more rows than the server allows.** Set `limit` at or below the server's `limits.maxLimit` (default 100) and paginate larger reads.
  Compare query limits with server config, including calls made by background jobs.
  [Payload limits](https://github.com/21nCo/superfunctions/blob/dev/datafn/docs/content/docs/documentation/security/payload-limits.mdx)
- **Visitors share one rate-limit bucket.** Where rate limiting is enabled, use a distinct, stable client identity from trusted request context in `rateLimit.keyExtractor` if the default namespace is shared.
  Look for constant keys or visitors falling back to `anonymous`, and check that two distinct visitors get different keys.
  [Rate limiting](https://github.com/21nCo/superfunctions/blob/dev/datafn/docs/content/docs/documentation/server/rate-limiting.mdx#custom-key-extractor)
