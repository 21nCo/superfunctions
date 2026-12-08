---
title: Getting started
description: Create an OpenAPI contract and exercise it locally.
---

Install the CLI in the application that owns the API:

```sh
npm install --save-dev @apifn/cli
npx @apifn/cli init .apifn/collection --yes
```

Point `apifn.config.ts` at your `@superfunctions/http` router. The router is the source of truth for paths, parameters, request bodies, responses, and security.

```ts
import { defineConfig } from "@apifn/cli";

export default defineConfig({
  router: "./src/router.ts",
  output: ".apifn",
  openapi: { info: { title: "My API", version: "1.0.0" } },
});
```

```sh
npx @apifn/cli generate
npx @apifn/cli validate .apifn/openapi.yml
```

Generation targets OpenAPI 3.1 and writes `.apifn/openapi.yml`, and `validate` checks the document. `mock` and `serve` each keep running until you stop them, so start them in separate terminals:

In the first terminal, a mock HTTP server on port 4010:

```sh
npx @apifn/cli mock .apifn/openapi.yml
```

In the second, an interactive explorer on port 4100 (`--open` opens it in the browser):

```sh
npx @apifn/cli serve .apifn/openapi.yml --open
```

Commit the spec, then gate changes to it with [`apifn check`](/docs/diff-and-ci). Read the [CLI reference](/docs/reference/cli) for flags and defaults.
