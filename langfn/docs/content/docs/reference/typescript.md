---
title: TypeScript package
description: Install the langfn package and the imports most apps use.
---

LangFn ships as one npm package, `langfn` (0.2.4), with subpath exports for each area.

## Install

```bash
npm install langfn@0.2.4
```

Python is not supported yet.

## Supported imports

```typescript
import { LangFn, langfn } from "langfn";
import { OpenAIChatModel, MockChatModel } from "langfn/models";
import { PromptTemplate } from "langfn/prompts";
import { createLangFnRouter } from "langfn/http";
import { ReActAgent } from "langfn/agents";
```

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

## Compatibility

See [Provider compatibility](/docs/reference/compatibility) for first-party provider support across completion, chat, streaming, tools, embeddings, and evaluation.

Starting with LangFn 0.3.0, the root export `getSchema()` returns `{ version: 1, schemas }` without a database or environment configuration.
Use the result in your app's migration configuration to provision tables. Existing apps with their own tables
can keep their current setup.

```typescript
import { getSchema } from "langfn";

export const langStorageSchema = getSchema({ include: ["traces", "prompts"] });
```

| Part | Storage class | Tables |
| --- | --- | --- |
| `traces` | `TraceStorage` | `langfn_traces`, `langfn_trace_spans`, `langfn_trace_feedback` |
| `prompts` | `PromptRegistry` | `langfn_prompts` |
| `cache` | `ResponseCache` | `langfn_cache` |
| `documents` | `DbVectorStore` | `langfn_documents` |

Omit `include` for all six tables. Pass your adapter as the first argument to each storage class.
Times use milliseconds, except `ResponseCache`, which uses seconds.
