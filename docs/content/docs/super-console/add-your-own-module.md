---
title: Add your own module
description: Define a capability manifest, bind it to your service, and enable it in the console.
---

**Super Console is alpha and built from source.** Build your module as a server-side adapter. Its manifest describes what operators can discover and do. Its handlers call your existing domain service in the authorized scope.

## Define a read operation

Install `@superfunctions/admin` in the module's server package. This example lists records from a service that already enforces record ownership for the actor and scope it receives. Start with a read before adding mutations.

```ts
import { createAdminCapabilityAdapter, defineAdminCapability } from "@superfunctions/admin";

const capability = defineAdminCapability({
  schemaVersion: "1.0",
  id: "example",
  displayName: "Example records",
  version: "1.0.0",
  description: "Browse records in the active project.",
  category: "example",
  availability: "optional-product",
  scopeLevels: ["installation", "workspace", "project"],
  navigation: [{ id: "example", label: "Example records", path: "/modules/example" }],
  resources: [{
    id: "records",
    label: "Records",
    description: "Records owned by the active project.",
    risk: "standard",
    idField: "id",
    displayFields: ["id", "name"],
    presentation: {
      listOperationId: "example.records.list",
      titleField: "name",
      columns: [{ field: "name", label: "Name" }],
    },
  }],
  operations: [{
    id: "example.records.list",
    title: "List records",
    description: "List records the operator can see.",
    route: { method: "GET", path: "/resources/records" },
    permission: "example.records.read",
    inputSchema: { type: "object", additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string" }, name: { type: "string" } },
            required: ["id", "name"],
            additionalProperties: false,
          },
        },
      },
      required: ["items"],
      additionalProperties: false,
    },
    target: { resource: "records", collection: true },
    safety: { classification: "read", idempotent: true, audit: "optional" },
    mcp: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }],
});

export function createRecordsAdapter(service: {
  list(input: { actorId: string; projectId: string }): Promise<{ id: string; name: string }[]>;
}) {
  return createAdminCapabilityAdapter(capability, {
    "example.records.list": async ({ context }) => {
      const projectId = context.scope.projectId;
      if (!projectId) throw new Error("Project scope is required");
      const items = await service.list({ actorId: context.actor.id, projectId });
      return { ok: true, data: { items } };
    },
  });
}
```

## Register and check the module

1. Instantiate `createRecordsAdapter` with your scoped service. Add it to the [installation's](/docs/super-console/install-and-connect) `adapters` list and add `example` to `enabledModules`.
2. Grant `example.records.read` to operators who should use it and authorize the installation, workspace and project chain. For this example, set the operator's `defaultScope` to that authorized chain, including `projectId`. The local starter defaults to installation scope, where **Example records** is hidden. Use the operation's scope when accessing data.
3. Sign in and open **Example records** from the console. Use the same project scope for the resource list, authorized REST registry, operation dispatch and MCP checks. Repeat with an operator lacking the permission and with a project they cannot access. For MCP, also authorize the `mcp` surface in the installation's `shellPolicy` for the intended operators and scope. The local starter only grants the registry and overview surfaces. With that MCP access and the operation permission, confirm that the operator can discover and invoke the read tool.

Use optional resource `presentation` metadata to identify list and detail operations, columns and titles. The console renders these through its generic pages. Keep authorization, ownership and validation in the operation and service contracts.

Before you add a mutation, declare its exact target and audit requirements. Use confirmation for destructive actions and configure the matching deployment services. See [Permissions, audit and confirmations](/docs/super-console/permissions-audit-and-confirmations) and the [admin contracts](https://github.com/21nCo/superfunctions/tree/dev/packages/admin#readme).
