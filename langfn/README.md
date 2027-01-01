# LangFn

<!-- region:intro -->
LangFn is the Superfunctions dual-language SDK for production LLM workflows. It ships aligned TypeScript and Python surfaces for model calls, prompts, tools, orchestration, state graphs, agents, RAG, observability, evaluation, HTTP routes, and MCP.
<!-- endregion:intro -->

Current release targets: TypeScript `0.3.0`, Python `0.1.0`.

## Install

TypeScript:

```bash
npm install langfn@0.3.0
```

Python: the Python SDK's release target is 0.1.0, which isn't on PyPI yet, and PyPI's only release (0.0.1) is an
early build that fails on import, so there is no Python install to recommend yet.

## Package surfaces

<!-- region:surfaces -->
- TypeScript root: `langfn`
- TypeScript subpaths: `langfn/models`, `langfn/prompts`, `langfn/tools`, `langfn/orchestration`, `langfn/graph`, `langfn/agents`, `langfn/observability`, `langfn/http`, `langfn/structured`, `langfn/rag`, `langfn/memory`, `langfn/evaluation`, `langfn/mcp`, `langfn/utils`
- Python root: `langfn`
- Python modules: `langfn.models`, `langfn.prompts`, `langfn.tools`, `langfn.orchestration`, `langfn.graph`, `langfn.agents`, `langfn.observability`, `langfn.http`, `langfn.structured`, `langfn.rag`, `langfn.memory`, `langfn.evaluation`, `langfn.mcp`
<!-- endregion:surfaces -->

## Quick start

TypeScript:

```typescript
import { langfn } from "langfn";
import { MockChatModel } from "langfn/models";

const client = langfn({
  model: new MockChatModel({ responses: ["hello from langfn"] })
});

const result = await client.complete("Say hello");
console.log(result.content);
```

Python:

```python
import asyncio

from langfn import LangFn
from langfn.models import MockChatModel


async def main() -> None:
    client = LangFn(model=MockChatModel(responses=["hello from langfn"]))
    result = await client.complete("Say hello")
    print(result.content)


asyncio.run(main())
```

## Release verification

Run the LangFn release gate from the repository root:

```bash
npm run gate:langfn-release
```

This gate builds `langfn` and the workspace packages it depends on, type-checks `langfn/typescript`, runs the full TypeScript test suite, and imports `langfn`, `langfn/models`, `langfn/http` and `langfn/mcp` from the built package. It runs no Python tests: only the Python SDK's core types, utilities, prompts, structured output, models, tools and MCP modules are in this repository so far, in [`langfn/python`](./python/), and that package has its own checks in CI. [RELEASE_GATE.md](./RELEASE_GATE.md) is the TypeScript release checklist.

## More docs

- [Release contract](./SPEC.md): `next`'s dual-language `0.1.0` contract. Where it differs from this repository's TypeScript `0.3.0` release (Python surfaces and tests, pooled transports, the duplication check and the HTTP, MCP and observability smoke checks), the gate above and [RELEASE_GATE.md](./RELEASE_GATE.md) describe what this release ships and checks.
- [Provider compatibility matrix](./COMPATIBILITY.md)
- [Release-gate checklist](./RELEASE_GATE.md)
- [TypeScript README](./typescript/README.md)
- [Python README](./python/README.md)

## Operator administration

`@langfn/admin` is LangFn's optional Super Console capability. Applications must
inject a durable `LangFnOperatorStore`, a scope-aware adapter over their real
trace storage, and a real `LangFn` client resolver. The package never creates a
default model client or silently selects credentials.

Profiles, prompts, and traces are isolated by installation, workspace, project,
and optional environment. Prompt runs require recent-auth confirmation, return
usage/trace metadata rather than model content, and project through the same
typed SDK, REST/OpenAPI, and MCP surfaces as Console.
