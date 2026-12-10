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

CLI schema discovery is not supported: this package does not export the shared
`getSchema` contract. Hosts must provision adapter tables explicitly.
