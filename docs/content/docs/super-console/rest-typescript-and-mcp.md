---
title: REST, TypeScript and MCP
description: Discover scoped admin operations and call them from scripts and agents.
---

**Super Console is alpha and built from source.** Point scripts and MCP clients at your configured console. The operator's authentication, requested scope, permissions and operation safety requirements apply to each surface.

## REST and OpenAPI

Use `/api/admin/v1` on your console origin. Authenticate with the mechanism your installation advertises. For example, use this request with a bearer credential only when the configured provider accepts that credential for operators.

```sh
curl --fail-with-body \
  -H "Authorization: Bearer ${CONSOLE_OPERATOR_TOKEN:?Set an operator credential}" \
  "https://console.example.test/api/admin/v1/registry?installationId=example-installation"
```

| Path under `/api/admin/v1` | Purpose |
| --- | --- |
| `GET /registry` | Discover enabled module manifests and authorized shell surfaces. |
| `GET /openapi.json` | Read the installation-wide OpenAPI 3.1 schema for enabled operations. Requires access to the `api` shell surface. |
| `/modules/{moduleId}/…` | Use the verb and path declared by the module's operation. |
| `POST /operations/{operationId}` | Invoke by operation ID with the operation input as JSON. |
| `POST /confirmations` | Request a confirmation for an authorized destructive operation. |
| `GET /mcp` | Discover MCP metadata, the endpoint and projected tools. |

Scope can be supplied through `installationId`, `workspaceId`, `projectId` and `environmentId` query parameters. The provider checks the requested scope. Use `GET /registry` to see the operations visible to the current operator in that scope. REST applies the provider's mutation authorization by HTTP method. With cookie authentication, include the provider's CSRF header on every `POST /operations/{operationId}` request, including reads and calls through the TypeScript client's `invokeOperation`. To read without a POST, use the operation's declared GET route when available. For writes, also follow the operation's [audit, idempotency and confirmation rules](/docs/super-console/permissions-audit-and-confirmations).

## TypeScript

Install the shared client with `npm install @superfunctions/admin`. Give it the API base URL, your provider's authentication headers and the intended scope. `registry()` returns enabled manifests visible to that operator.

```ts
import { createAdminClient } from "@superfunctions/admin";

const credential = process.env.CONSOLE_OPERATOR_TOKEN;
if (!credential) throw new Error("Set an operator credential");

const client = createAdminClient({
  baseUrl: "https://console.example.test/api/admin/v1",
  headers: { authorization: `Bearer ${credential}` },
  scope: { installationId: "example-installation" },
});

const modules = await client.registry();
const overview = await client.overview();
```

Use `invokeOperation(id, input, options)` for an operation ID from the registry, or `invoke(moduleId, route, input, options)` for the declared HTTP route. `issueConfirmation(id, input)` returns a receipt. Pass its `token` as `confirmationToken` when invoking the bound operation, along with `idempotencyKey` for an idempotent write.

## MCP

Connect a Streamable HTTP client to the endpoint from `GET /mcp`, normally `/api/admin/v1/mcp/transport`. Configure the client's operator authentication and scope for requests to that endpoint. List tools for the active operator and use the returned name and input schema. Start with a read tool.

Mutation tools project a reserved `_admin` object when they expose controls. Supply `_admin.idempotencyKey` for an idempotent write and `_admin.confirmationToken` when confirmation is required. With cookie authentication, send the provider's CSRF header on the MCP transport request that invokes the mutation. The tool adapter strips the `_admin` controls before the function validates domain input. The same dispatcher checks policy and safety. Audit records distinguish MCP calls from HTTP calls, including HTTP calls made through the TypeScript client.

[Install and connect](/docs/super-console/install-and-connect) · [McpFn documentation](https://mcpfn.com/docs)
