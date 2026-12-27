---
title: "ApiFn"
description: "Generate, check, test, mock, diff and document APIs from one contract."
---

ApiFn is a code-first API toolkit. Generate OpenAPI 3.1 from a `@superfunctions/http` router, then use the spec to gate changes in CI, run portable request collections, mock responses, generate snippets and SDKs, and render an interactive reference.

**Status:** beta, pre-1.0. The packages are on npm (`@apifn/cli` 0.1.4, `@apifn/core` 0.3.0, the others 0.0.x to 0.1.x) and can change between minor releases. Use the scoped names: the unscoped `apifn` package on npm belongs to someone else. The Python package is not published yet.

## Install

```sh
npm install --save-dev @apifn/cli
```

Then run `npx @apifn/cli --help`, or start with [Getting started](/docs/getting-started).

Source: [apifn on GitHub](https://github.com/21nCo/superfunctions/tree/dev/apifn).
