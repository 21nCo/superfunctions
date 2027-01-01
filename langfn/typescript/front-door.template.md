# LangFn

<!-- include ../README.md#intro -->

This is the TypeScript package, `langfn` on npm. The Python SDK releases separately.

Current release targets: TypeScript `0.3.0`, Python `0.1.0`.

## Install

```bash
npm install langfn@0.3.0
```

The Python package releases on its own schedule. Its only PyPI release (0.0.1) is an early build that fails on
import, so there is no Python install to recommend yet.

## Quick start

```typescript
import { langfn } from "langfn";
import { MockChatModel } from "langfn/models";
import { PromptTemplate } from "langfn/prompts";

const client = langfn({
  model: new MockChatModel({ responses: ["Hello Ada"] })
});

const prompt = new PromptTemplate({ template: "Say hi to {name}" });
const response = await client.complete(prompt.format({ name: "Ada" }));

console.log(response.content);
```

Swap `MockChatModel` for a provider model such as `OpenAIChatModel` from `langfn/models` to call a real model.

## OpenAI options

`OpenAIChatModel` takes a temperature, an output limit and a JSON output format. They apply to every `complete()`,
`chat()` and `stream()` call of that model. `OpenAIEmbeddings` takes the vector size.

```typescript
import { OpenAIChatModel } from "langfn/models";
import { OpenAIEmbeddings } from "langfn/rag";

const apiKey = process.env.OPENAI_API_KEY;

const model = new OpenAIChatModel({
  apiKey,
  temperature: 0,
  maxTokens: 500,
  responseFormat: {
    type: "json_schema",
    name: "city",
    strict: true,
    schema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false
    }
  }
});

const embeddings = new OpenAIEmbeddings({ apiKey, model: "text-embedding-3-large", dimensions: 1536 });
```

- `responseFormat: { type: "json_object" }` asks for any JSON object; the prompt must then mention JSON.
- `maxTokens` is sent as `max_tokens`, which OpenAI's reasoning models (o-series and GPT-5) refuse. For those models use
  `ResponsesChatModel` with `maxOutputTokens`.
- `OpenAIEmbeddings` also takes `organization` and `project`, as `OpenAIChatModel` does.
- `embedDocuments()` throws a `ProviderError` when the answer does not hold exactly one vector for each text.
- Options you leave out are not sent.
- A completion `cache` on the client is looked up by prompt, provider, model name and metadata, not by these options. Give
  models with different options their own cache.

## Imports

The root export is the client; each area of the SDK has its own subpath.

```typescript
import { LangFn, langfn } from "langfn";
import { OpenAIChatModel, MockChatModel } from "langfn/models";
import { PromptTemplate } from "langfn/prompts";
import { createLangFnRouter } from "langfn/http";
import { ReActAgent } from "langfn/agents";
```

<!-- include ../README.md#surfaces -->

## Compatibility

See [COMPATIBILITY.md](../COMPATIBILITY.md) for first-party provider support across completion, chat, streaming, tools,
embeddings, and evaluation.

Import `getSchema()` to describe the tables for the optional `TraceStorage`, `PromptRegistry`, `ResponseCache`,
and `DbVectorStore` helpers. It returns `{ version, schemas }` without a database. Pass the result to your
app's migration setup and use `include` to choose only the storage you use.

```typescript
import { getSchema } from "langfn";
import { TraceStorage } from "langfn/observability";

export const traceSchema = getSchema({ include: ["traces"] });
// After provisioning the tables and creating your adapter:
const traceStorage = new TraceStorage(db, { feedbackIds: true });
```

Omit `include` for all six tables.

| Part | Tables | What they store |
| --- | --- | --- |
| `traces` | `langfn_traces`, `langfn_trace_spans`, `langfn_trace_feedback` | Traces, spans, and feedback with fractional ratings |
| `prompts` | `langfn_prompts` | Versioned prompt templates |
| `cache` | `langfn_cache` | Cached responses with expiry times in seconds |
| `documents` | `langfn_documents` | Documents and embeddings for the reference vector store |

Pass your configured adapter as the first constructor argument. When defining ORM mappings, use the
physical column names `token_usage` for trace `usage` and `cache_key` for cache `key`.
Enable `feedbackIds` with the generated trace tables. Trace IDs must be unique across tenants within a table.

The `getSchema()` tables are tested with the Drizzle adapter on SQLite, PostgreSQL, and MySQL.
The generated schema declares a 255-character limit for indexed strings. On MySQL, keys must not end
in a blank. MySQL truncates trailing blanks beyond 255 characters without an error, even in strict mode.
The PostgreSQL and SQLite migrations use `TEXT` without that character limit.

On MySQL, widen `input`, `output`, `content`, and `template` to `LONGTEXT` if you store text over 64 KB.
MySQL's usual case-insensitive collation treats keys and scope IDs that differ only by letter case as equal.

## Documentation

- [Getting started](../docs/content/docs/getting-started.md)
- [Models and providers](../docs/content/docs/models-and-providers.md),
  [prompts and structured output](../docs/content/docs/prompts-and-structured.md) and
  [streaming and tools](../docs/content/docs/streaming-and-tools.md)
- [Workflows](../docs/content/docs/workflows.md), [memory and RAG](../docs/content/docs/memory-and-rag.md) and
  [observability and evaluation](../docs/content/docs/observability-and-evaluation.md)
- [HTTP routes](../docs/content/docs/http.md) and [MCP](../docs/content/docs/mcp.md)
- [Operations and limits](../docs/content/docs/operations-and-limits.md)
- [Package exports](../docs/content/docs/reference/package-exports.md) and
  [release gate](../RELEASE_GATE.md)

Release checks, from the repository root:

```bash
npm --prefix langfn/typescript run build
npm --prefix langfn/typescript test
npm run gate:langfn-release
```

## Packages

`langfn` is the whole TypeScript SDK; there are no scoped packages to install alongside it.

| Package | What it is |
| --- | --- |
| `langfn` (npm) | The TypeScript SDK: the client at the root and each area under its own subpath |
| `langfn` (PyPI) | The Python SDK, released separately; its current PyPI release isn't usable yet |
