---
title: Modules
description: Choose which public Superfunctions adapters an installation can operate.
---

**Super Console is alpha and built from source.** Each installation supplies its own adapters and explicitly enables module IDs. An adapter wraps the function's own scoped operator service and supplies the manifest for its resources, actions, routes and navigation.

## Modules in the representative installation

The table covers the representative installation's modules documented on this site. For the complete list, see the [example installation source](https://github.com/21nCo/superfunctions/blob/dev/superconsole/examples/dev-installation.ts). “Enabled in the example” describes the representative composition once you supply the corresponding services. Your own installation decides what to enable.

| Module ID | Example status | What operators can manage |
| --- | --- | --- |
| `apifn` | Enabled in the example | OpenAPI contracts and environment targets. |
| `authfn` | Enabled in the example | Users and sessions in the authorized scope. |
| `billfn` | Enabled in the example | Scoped billing resources and operations. |
| `clifn` | Unavailable | There is no server-side operator service for process-local CLI operations. |
| `datafn` | Enabled in the example | DataFn resources backed by its operator service. |
| `extfn` | Unavailable | There is no server-side service for managing the extension lifecycle. |
| `filefn` | Enabled in the example | Files and related storage operations. |
| `hostfn` | Enabled in the example | Hosting resources backed by the configured operator service. |
| `plugfn` | Enabled in the example | Project-owned connections, workflows, webhooks and sync jobs. |
| `searchfn` | Enabled in the example | Indexes and collections served by the configured search adapter. |

## Other public adapter manifests

These manifests are available in the source tree. Integrate them separately and supply their own function services.

| Module ID | What the manifest describes |
| --- | --- |
| `langfn` | Model profiles, prompt templates, invocations and redacted traces. |
| `logfn` | Log events and sinks. This adapter is nested and requires a compatible `watchfn` owner adapter with the declared mount. |
| `mailfn` | Mail operations backed by a scope-aware MailFn service. |
| `memoryfn` | Environment-scoped memory search and ingestion. |
| `secfn` | Operations backed by the vault, audit, scanner and rate-limit services. |
| `sendfn` | Project-owned communications backed by the SendFn client. |

## Registration, enabling and visibility

1. Register the adapters in `adapters`. Registering an unavailable adapter can preserve its reason in the registry. Enabling it is rejected.
2. Name the modules you want under `enabledModules` and include their declared dependencies. Nested adapters also need their enabled owner and mount. Startup rejects unknown IDs, missing dependencies and collisions.
3. Give each operator the permissions and scope appropriate to their work. An enabled module's routes and tools are still subject to authorization. A disabled module cannot be invoked. Use the authorized [REST registry](/docs/super-console/rest-typescript-and-mcp) to check what the active operator can discover.

The manifest's `required-product` and `optional-product` labels describe the capabilities. Both still require an explicit selection. Start with [Install and connect](/docs/super-console/install-and-connect) or [add your own module](/docs/super-console/add-your-own-module).
