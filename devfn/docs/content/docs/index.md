---
title: DevFn
description: One worktree, its own running stack.
---

DevFn runs each worktree's local stack on its own ports and URLs. One command starts your native app processes and Docker Compose services, waits until they're ready, and gives each a stable URL (`.localhost` by default), so several worktrees can run side by side on their own ports and, unless you configure sharing, their own data.

**Status:** early release, version 0.1. All eight `@devfn/*` packages are on npm (`@devfn/cli` 0.1.1). macOS and Linux are the tested hosts, and it needs Node 22 or newer. Version 0.1 keeps its state in the CLI rather than a background daemon, and minor releases can change the manifest and commands.

```sh
npm install --save-dev @devfn/cli
```

With 0.1.1, run the CLI as `node node_modules/@devfn/cli/dist/index.js`: through npm's bin link (`npx @devfn/cli`) it exits without doing anything. [Getting started](/docs/getting-started) shows a shell function for it.

Start with [getting started](/docs/getting-started), then define a [manifest](/docs/configuration) and run a [profile](/docs/lifecycle). Read [trust and exposure](/docs/security) before loading a manifest or opening a public port. Existing projects can follow the [migration guide](/docs/migration).

DevFn runs your stack locally. It doesn't deploy, build browser extensions, or replace Docker Compose, Wrangler or Xcode: it starts them through adapters.
