---
title: LangFn
description: A TypeScript SDK for model calls, tools, workflows, retrieval and evaluation that runs inside your own code.
---

LangFn is a TypeScript library for building model workflows in your own application. It gives
you one client for OpenAI, Anthropic, Google, Mistral and Ollama, plus prompts, structured
output, tools, state graphs and agents, memory and retrieval, tracing, evaluation, HTTP routes
and an MCP adapter. Your code decides which model runs, which tools it may call and where
traces are stored.

```sh
npm install langfn
```

```ts
import { langfn } from "langfn";
import { MockChatModel } from "langfn/models";

const client = langfn({ model: new MockChatModel({ responses: ["Hello Ada"] }) });
const response = await client.complete("Say hi to Ada");
console.log(response.content); // "Hello Ada"
```

`MockChatModel` needs no API key, so the snippet runs as is. [Getting started](/docs/getting-started)
swaps it for a real provider.

**Status:** `langfn` 0.2.4 on npm, TypeScript only. The API is pre-1.0 and can
change between minor releases. Python is not supported yet.

## Where to go next

- [Getting started](/docs/getting-started): install, a mock call, then a real OpenAI call.
- [Models and providers](/docs/models-and-providers): constructors, timeouts and streaming per provider.
- [Streaming and tools](/docs/streaming-and-tools): define tools and control what they can reach.
- [Workflows and agents](/docs/workflows): chains, state graphs and agent patterns.
- [Provider compatibility](/docs/reference/compatibility): which provider supports streaming, tools and embeddings.
