---
title: Getting started
description: Install LangFn, run a call with the mock model, then call a real model.
---

## Install

```sh
npm install langfn
```

`langfn` exports a root client plus subpaths such as `langfn/models`, `langfn/prompts` and
`langfn/tools`. The [package exports](/docs/reference/package-exports) page lists them all.

## A first call, no API key needed

`MockChatModel` returns the responses you give it, which makes it useful for setup and tests:

```ts
import { langfn } from "langfn";
import { MockChatModel } from "langfn/models";
import { PromptTemplate } from "langfn/prompts";

const client = langfn({
  model: new MockChatModel({ responses: ["Hello Ada"] }),
});

const prompt = new PromptTemplate({ template: "Say hi to {name}" });
const response = await client.complete(prompt.format({ name: "Ada" }));
console.log(response.content); // "Hello Ada"
```

## Call a real model

Swap the mock for a provider. Keep the API key on the server, read it from the environment, and
set a timeout: `timeout` is the time allowed for each attempt, in milliseconds. Rate-limit and timeout
errors are retried, so see [Operations and limits](/docs/operations-and-limits) for a deadline across
retries.

```ts
import { langfn } from "langfn";
import { OpenAIChatModel } from "langfn/models";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("Set OPENAI_API_KEY");

const client = langfn({
  model: new OpenAIChatModel({ apiKey, model: process.env.OPENAI_MODEL ?? "gpt-4o-mini", timeout: 30_000 }),
});

const response = await client.complete("Explain optimistic concurrency in one sentence.");
console.log(response.content);
```

The call throws on a missing or rejected key, a rate limit or a timeout; catch those where you
handle other request errors. Anthropic, Google, Mistral and Ollama work the same way with their
own constructors; see [Models and providers](/docs/models-and-providers).

## Next steps

- [Streaming and tools](/docs/streaming-and-tools): stream tokens and let the model call your functions.
- [Prompts and structured output](/docs/prompts-and-structured): templates and validated JSON output.
- [Workflows and agents](/docs/workflows): chain steps or build a state graph.
