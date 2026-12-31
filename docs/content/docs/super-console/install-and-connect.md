---
title: Install and connect
description: Build Super Console from source, sign in locally, and connect an installation.
---

**Super Console is alpha and built from source.** The npm package named `superconsole` belongs to another project.

## Build from a fresh clone

Use Node.js 22 and run these commands from the root of the public checkout. Keep the commit you build pinned when you deploy.

```sh
git clone --branch dev https://github.com/21nCo/superfunctions.git
cd superfunctions
corepack enable
pnpm install --frozen-lockfile
pnpm run build --filter=superconsole --filter=authfn --filter=@authfn/admin --filter=@authfn/password --filter=@superfunctions/db --concurrency=1 --force
```

This builds the console server entry, the standalone Node application, and the AuthFn packages for the local example below. Use `--force` to produce the standalone `superconsole/build` directory, which Turbo does not restore from its cache.

## Sign in to an empty local installation

The example creates one AuthFn operator in memory and grants that operator access only to the local shell. Use it on loopback with disposable data. Restarting clears its accounts and sessions.

From the checkout root, copy the [example installation](https://github.com/21nCo/superfunctions/blob/dev/docs/content/docs/super-console/local-installation.mjs) and run the [local start script](https://github.com/21nCo/superfunctions/blob/dev/docs/content/docs/super-console/start-local.sh).

```sh
cp docs/content/docs/super-console/local-installation.mjs .
sh docs/content/docs/super-console/start-local.sh
```

Once the script is running, open `http://127.0.0.1:4178/sign-in` in your browser. Sign in with `operator@example.test` and `test-password-for-local-console`. The Overview opens with no function modules. This setup uses the AuthFn session flow. Its shell exposes only the registry and overview to the signed-in local operator.

## Connect your services

1. Put your deployment composition in a local server module. Use the public `superconsole/server` entry in a server workspace that depends on the built console. Export the composed instance as the default export. Set the installation environment variable used in the local start script to the absolute path or `file://` URL of the compiled module. The console loads it once per process.
2. Connect your operator provider and resolve authenticated identities to operators with explicit permissions and an authorized scope. With AuthFn, connect `createAuthFnOperatorAuth` to your own configured AuthFn service and operator directory. For service credentials, use a provider that explicitly authenticates them as operators. Match the OpenAPI schemes and CSRF header to your provider.
3. Instantiate the [function adapters](/docs/super-console/modules) with your scoped domain services, pass them as `adapters` and name the IDs you intend to operate under `enabledModules`. The empty array is a supported shell-only configuration.
4. Supply the audit, authorization, idempotency and confirmation services required by the selected operations. See [Permissions, audit and confirmations](/docs/super-console/permissions-audit-and-confirmations). Use durable services, HTTPS, the actual console origin and secure cookies for a hosted installation.

If the API returns HTTP 503 and says the console has not been composed, check that the environment points to the installation module. If boot fails, check its imports, enabled module IDs, dependencies and required safety services. After sign-in, compare the visible modules with the enabled IDs and the operator's permissions in the active scope.

[Super Console overview](/docs/super-console) · [Deployment composition example](https://github.com/21nCo/superfunctions/blob/dev/superconsole/examples/dev-installation.ts)
