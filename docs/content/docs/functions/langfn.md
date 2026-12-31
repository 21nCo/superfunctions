---
title: LangFn
description: Run LLM calls, tools, structured output, state graphs, and evaluation inside your TypeScript code.
---

LangFn is a TypeScript SDK for model workflows that run inside your own application. It provides one client across OpenAI, Anthropic, Google, Mistral, and Ollama, plus prompts, structured output, tools, orchestration graphs, agents, tracing, evaluation, HTTP helpers, and MCP integration. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You want one TypeScript client across multiple model providers with streaming, tools, and structured outputs.
- You need deterministic tests with `MockChatModel` before wiring live provider keys.
- You want your application to control tool permissions, state graphs, and where traces are stored.

## When not to use it

- You need a hosted prompt-management or agent-execution service rather than an in-process library.
- You need a published Python package today. Only the TypeScript package is ready to install from npm.

## Server pattern

LangFn does not follow [the common pattern](/docs/common-pattern) for server declarations. Construct a client directly with `langfn({ model })`. Starting with LangFn 0.3.0, use the root `getSchema()` export in your app's migration configuration to provision tables for the optional storage helpers.

## Install

```sh
npm install langfn
```

## Smallest example

`MockChatModel` runs locally without an API key:

```js
import { langfn } from "langfn";
import { MockChatModel } from "langfn/models";

const client = langfn({
  model: new MockChatModel({ responses: ["Hello from LangFn"] }),
});

const result = await client.complete("Say hello");
console.log(result.content);
```

## What it works with

- [MemoryFn](/docs/functions/memoryfn) for scoped long-term recall in agent workflows.
- [McpFn](/docs/functions/mcpfn) via `langfn/mcp` to connect model calls with MCP tools.
- [`@superfunctions/http`](/docs/packages/http) via `langfn/http` and [Super Console](/docs/super-console) operator administration (`@langfn/admin`, not on npm yet).

## Full documentation

Read the [LangFn documentation](https://langfn.com/docs) for providers, streaming, tools, workflows, and evaluation, or return to [Functions](/docs/functions).
