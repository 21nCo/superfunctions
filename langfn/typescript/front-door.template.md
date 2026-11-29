# LangFn

<!-- include ../README.md#intro -->

This is the TypeScript package, `langfn` on npm. The Python package is `langfn` on PyPI and releases separately.

Current release targets: TypeScript `0.2.3`, Python `0.1.0`.

## Install

```bash
npm install langfn@0.2.3
```

Python users install the Python package, which releases on its own schedule (see
[its PyPI page](https://pypi.org/project/langfn/) for published versions):

```bash
pip install langfn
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

Swap `MockChatModel` for a provider model such as `OpenAIChatModel` from `langfn/models` to call a real model.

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

CLI schema discovery is not supported: this package does not export the shared `getSchema` contract. Hosts must
provision adapter tables explicitly.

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
| `langfn` (PyPI) | The Python SDK; it releases separately, so check its own release notes for what it covers |
