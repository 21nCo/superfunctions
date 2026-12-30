---
title: MdFn
description: Markdown-native authoring engine and editor adapters that preserve source formatting across headless, browser, and collaborative workflows.
---

MdFn is a Markdown-native authoring engine and editor suite where Markdown remains the canonical document format. Opening and saving without edits preserves the exact bytes, visual edits rewrite only touched blocks when source spans remain mappable, unsupported constructs survive as opaque nodes with diagnostics, and raw HTML is disabled by default. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want a structured Markdown editor for React, Svelte, Solid, or plain DOM whose saved output stays clean, diff-friendly Markdown.
- You need headless Markdown parsing, transactional edits, undo/redo, safe rendering, and sidecar comments or suggestions separate from the Markdown source.
- You want optional real-time collaboration (`@mdfn/collab`) or document persistence (`@mdfn/server`) sharing the same extension contract.

## When not to use it

- You only need a one-way Markdown-to-HTML converter with no editing model, source preservation, or structured transactions.
- You need a Python or Swift SDK; MdFn is JavaScript and TypeScript only.

## Install

```sh
npm install @mdfn/facade
```

`@mdfn/facade` bundles the headless controller, Markdown parser, safe renderer, and default extensions. For browser UI, add `@mdfn/dom` for vanilla DOM, or `@mdfn/react`, `@mdfn/svelte`, or `@mdfn/solid`. React, Svelte, and Solid also have optional styled shells in the matching `@mdfn/components-*` package. Add `@mdfn/server` or `@mdfn/collab` for persistence and collaboration.

## Smallest example

Create a headless MdFn controller, apply a source-preserving transaction, read the updated Markdown, and destroy the controller:

```js
import { createMdfn, Transaction } from "@mdfn/facade";

const editor = createMdfn({ markdown: "# Hello\n\nStart writing.\n" });
editor.dispatch(new Transaction().replaceSource(2, 7, "Welcome"));
console.log(editor.getState().markdown);
editor.destroy();
```

Expect `# Welcome` followed by the untouched body paragraph. Source offsets are JavaScript string offsets; subscribe with `editor.subscribe(...)` to observe state changes, and call `editor.destroy()` when an editor instance unmounts.

## Server setup

MdFn does not follow the [common pattern](/docs/common-pattern). Its primary entry point (`@mdfn/facade` and the framework editor packages) is a headless and browser authoring engine, and its optional persistence package (`@mdfn/server`) uses its own setup rather than a two-step declaration and `createServer({ database })` flow.

## What it works with

- React, Svelte, Solid, and vanilla DOM through `@mdfn/react`, `@mdfn/svelte`, `@mdfn/solid`, `@mdfn/dom`, and styled component shells built with [UIFn](https://uifn.dev/docs).
- [FileFn](/docs/functions/filefn) through `@mdfn/filefn` for editor asset uploads, [SearchFn](/docs/functions/searchfn) through `@mdfn/searchfn` for document search, and `@mdfn/ai` for AI editing helpers.

## Full documentation

Read the [MdFn docs](https://mdfn.dev/docs) for framework editors, source preservation guarantees, rendering security, collaboration, and server persistence. See [Functions](/docs/functions) for current release status.
