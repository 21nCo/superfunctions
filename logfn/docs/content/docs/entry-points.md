---
title: "Entry points"
description: "LogFn's package entry points: the root, browser and server entries and the shared conformance files."
---

| Import | Contents |
| --- | --- |
| `@logfn/core` | Logger, pipeline stages, console and HTTP sinks, plus both helper sets below |
| `@logfn/core/browser` | Everything runtime-neutral plus `captureBrowserErrors` and `attachFlushHooks`; no server code |
| `@logfn/core/server` | Everything runtime-neutral plus `registerProcessHandlers` |
| `@logfn/core/conformance/key-decision-events.json` | Key-decision event fixtures for producers and consumers |
| `@logfn/core/conformance/redaction-vectors.json` | Shared redaction vectors (also used by the Python version in the repository, which is not released yet) |

Each JavaScript entry (`@logfn/core`, `/browser` and `/server`) ships ESM (`.js`),
CommonJS (`.cjs`) and type declarations. No
entry imports a Node or DOM module, so all of them bundle for browsers; the
package tests bundle `browser` and the root entry with esbuild's browser
platform and fail on any Node built-in.
