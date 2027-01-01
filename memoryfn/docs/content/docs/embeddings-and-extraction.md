---
title: Embeddings and extraction
description: Configure supported providers and understand ingestion and deduplication behavior.
---

The `memoryfn()` factory currently supports OpenAI for `embedder.provider` and `llm.provider`. An embedder is required for semantic retrieval. The built-in embedder defaults to `text-embedding-3-small`, requests the storage dimension when known, batches inputs, and checks response count and order. The default batch size is 2048; configured values must be an integer from 1 through 2048. Each request also stays within OpenAI's 300,000-token limit for all its inputs, counting the UTF-8 bytes of each input as an upper bound of its tokens; a single larger input is sent alone. Embeddings come back in input order, and a failed request fails the whole call, so a document upsert leaves the previous source unchanged.

```ts
const memory = memoryfn({
  storage: { kind: "pg", url: process.env.MEMORY_DATABASE_URL! },
  embedder: {
    provider: "openai",
    model: "text-embedding-3-small",
    apiKey: process.env.OPENAI_API_KEY!,
    dims: 1536,
  },
});
```

The factory rejects unsupported provider values and missing API keys at initialization. For another provider, inject an `Embedder` or `LLMProvider` into the `MemoryFn` constructor with a compatible `StorageAdapter`; the factory does not select custom provider names.

MemoryFn uses LangFn for OpenAI embeddings and chat completions. It reads `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, and `OPENAI_PROJECT_ID` when you create the configured providers. Each request has a ten-minute timeout and is retried up to twice after a timeout, connection failure, or HTTP 408, 409, 429, or 5xx response. Node's built-in `fetch` can end an attempt after about five minutes without response headers, before the ten-minute timeout; MemoryFn retries it like a connection failure. If reading the body of a non-retryable HTTP response times out, MemoryFn surfaces its HTTP status without retrying. MemoryFn skips retries when OpenAI sends `x-should-retry: false` and uses `Retry-After` when `retry-after-ms` is zero and the resulting delay is positive and under 60 seconds.

Classified OpenAI request failures throw LangFn errors. A successful chat or embeddings response with malformed JSON can throw a `SyntaxError`. If your app checks for an error class from the `openai` package, update that check. HTTP errors still expose the numeric `status` field. The OpenAI SDK's debug logging is no longer available.

Without an LLM, `add()` stores supplied content as one memory. With an LLM, it extracts facts, embeds them, checks for vector duplicates, and may resolve updates or relationships. The deduplication threshold is 0.95. Extracted tags are descriptive metadata; they never replace caller scope.

Multi-fact extraction is **not an atomic batch**. A failure may occur after some facts have been inserted. Reconcile before replaying an entire batch, or use explicit single-memory writes for confirmed user memory until the application has an ingestion job with recovery. A conflicting fact requires adapter transactions for its new row, revision changes, and relationships; without `transaction()`, `add()` throws `MEMORY_TRANSACTION_REQUIRED` before writing that fact. See [operations and limits](/docs/operations-and-limits) for unsupported configuration fields.
