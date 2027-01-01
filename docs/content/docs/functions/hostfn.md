---
title: HostFn
description: Deploy Node.js apps to Linux VPS and bare-metal servers over SSH with PM2, Nginx, SSL, and automatic rollbacks.
---

HostFn is a deployment CLI for shipping Node.js applications and monorepos to Linux servers over SSH without Docker or Kubernetes. It handles server setup, file sync, builds, PM2 process reloads, Nginx reverse proxies, Let's Encrypt SSL certificates, health checks, and automatic rollbacks, and also exposes a `hostfn/operator` API for control planes. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You want to deploy one or more Node.js services to Linux VPS or bare-metal servers over SSH with health-checked rollbacks.
- You want repeatable environment variable sync, server host-key pinning for CI, and Cloudflare Workers route syncing (`hostfn routes sync`).
- You need a scoped deployment operator service (`hostfn/operator`) for an administrative control plane.

## When not to use it

- You deploy non-Node.js runtimes today. Only Node.js applications are currently supported.
- You want a managed Kubernetes or serverless container platform rather than SSH-managed Linux hosts.

## Server pattern

HostFn does not follow [the common pattern](/docs/common-pattern). It is a deployment CLI and optional operator library with no product server and no database tables.

## Install

Install the CLI globally (or run with `npx hostfn --help`), or install it locally to import `hostfn/operator`:

```sh
npm install hostfn
```

## Smallest example

Track a scoped deployment target in memory with the `hostfn/operator` entry point (no remote SSH host required):

```js
import {
  HostFnOperatorService,
  MemoryHostFnOperatorStore,
} from "hostfn/operator";

const store = new MemoryHostFnOperatorStore();
const scope = {
  installationId: "inst-1",
  workspaceId: "ws-1",
  projectId: "proj-1",
  environmentId: "prod",
};

await store.putTarget({
  id: "target-1",
  scope,
  name: "api",
  server: "ubuntu@prod.example.com",
  runtime: "nodejs",
  status: "ready",
  updatedAt: new Date().toISOString(),
});

const service = new HostFnOperatorService(store, {});
const targets = await service.listTargets(scope);
console.log(targets.map((target) => target.name));
```

For direct VPS deployments from the terminal, run `npx hostfn init`, `npx hostfn server setup user@host`, and `npx hostfn deploy production`.

## What it works with

- Linux servers with SSH, `rsync`, PM2, and Nginx, plus GitHub Actions or other CI runners.
- `@hostfn/cloudflare` for declarative Cloudflare Workers route synchronization.
- [Super Console](/docs/super-console) through the operator API (`hostfn/operator`).

## Full documentation

Read the [HostFn documentation](https://hostfn.com/docs) for `hostfn.config.json`, server setup, monorepo strategies, and CI deployment, or return to [Functions](/docs/functions).
