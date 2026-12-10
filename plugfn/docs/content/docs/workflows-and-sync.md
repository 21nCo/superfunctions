---
title: Workflows and sync
description: Run provider actions and persisted integration jobs.
---

PlugFn coordinates provider actions, workflows, sync jobs, checkpoints, events, and metrics. The TypeScript router includes workflow discovery, sync-job create/list/get/cancel, checkpoint upsert, event list, and metrics routes. Keep workflow execution server-side and authorize it against the derived principal.

Workflows record their executions in the database. Put a stable `idempotencyKey` in the trigger payload, one per logical trigger, so a retried trigger finds the existing execution instead of starting a new one. PlugFn looks for the key among the workflow's latest 1,000 executions, so a retry that arrives after more newer runs starts a new execution. Triggers with the same key are queued one after another only within one process; when several server instances run workflows, configure a shared `coordinator` so they don't start the same key at once. Without an `idempotencyKey`, PlugFn uses the payload's string `id` as the key (except for webhook deliveries), so two triggers that reuse an entity ID share one execution. With neither, each trigger starts a new execution, or fails with `WORKFLOW_IDEMPOTENCY_KEY_REQUIRED` when a workflow `coordinator` is configured. Provider actions are not guaranteed to run exactly once, so make them safe to repeat. Delay steps don't run yet: they fail with an error until PlugFn has a durable scheduler, because an in-process timer would be lost on restart. See the [provider throttle runbook](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/runbooks/provider-throttle-incident.md).

## Execute an action on the server

Use the `plug` instance from [setup](/docs/getting-started). Derive the actor from the host's verified session and select a connection owned by that actor:

```ts
import type { PlugFn, PlugFnActor } from "plugfn";

export async function listRepositories(plug: PlugFn, actor: PlugFnActor, connectionId: string) {
  return plug.action("github", "repos.list", {
    userId: actor.userId,
    actor,
    connectionId,
    params: { visibility: "all", startPage: 1, maxPages: 1 },
    cache: false,
  });
}
```

The result is the action's data (an array for `repos.list`), not an HTTP envelope. A missing provider/action, invalid parameters, unavailable connection, or provider failure rejects the promise. Use the provider's parameter schema and connection scopes; do not forward arbitrary browser action names or credentials into this helper. Retry only operations whose semantics are safe to repeat.

## Queue and inspect a sync job

Register `gmailProvider` from `@plugfn/providers` on the server, configure its OAuth application, and connect Gmail with the scopes required by `mail.sync`. `mail.sync` requires a nonempty, authenticated `tenantId` on the principal and connection; a user-only connection cannot run this example. The browser client can then request an authorized sync job; the server worker performs it:

```ts
import { createPlugFnClient } from "@plugfn/client";
const client = createPlugFnClient({ baseUrl: "/api/plugfn", credentials: "include" });
const connections = await client.listConnections({ provider: "gmail" });
const connection = connections.find((item) => item.status === "active");
if (!connection) throw new Error("Connect Gmail first");
const job = await client.createSyncJob({
  provider: "gmail", connectionId: connection.id, resource: "messages", mode: "full",
});
console.log(job.id, job.status);
const current = await client.getSyncJob(job.id);
console.log(current.fetchedCount, current.persistedCount, current.error);
// Optional user cancellation: await client.cancelSyncJob(job.id);
```

Resource identifiers are provider-defined; confirm them in that provider's sync definition. A queued job does not run itself. In an authorized server worker, call `await plug.sync.processQueued({ limit: 10 })` on the application's schedule. Register a persistence sink before expecting fetched records to reach your application's database, and inspect `persistedCount` separately from `fetchedCount`. The browser client manages jobs and checkpoints; it does not execute arbitrary provider actions.

## Persisted workflows

The high-level facade exposes listing, enable/disable/delete, statistics, and trigger rehydration for stored workflows. It does not expose a `plug.workflows.create()` or browser workflow execution method. Hosts can author stored definitions through `AdapterWorkflowStorage`, register serializable action names through `workflows.runtime`, and activate them with `plug.workflows.enable(id)`.

```ts
import { AdapterWorkflowStorage, WorkflowStatus, type PlugFn, type PlugFnActor, type WebhookWorkflowBinding } from "plugfn";
import type { Adapter } from "@superfunctions/db";

export async function createWorkflow(
  database: Adapter,
  plug: PlugFn,
  actor: PlugFnActor,
  binding: WebhookWorkflowBinding,
) {
  if (!actor.tenantId || actor.tenantId !== binding.tenantId) {
    throw new Error("Workflow tenant does not own this installation");
  }
  const storage = new AdapterWorkflowStorage(database);
  const workflow = await storage.create({
    userId: actor.userId, tenantId: actor.tenantId,
    name: "Handle a push",
    status: WorkflowStatus.Disabled,
    definition: {
      trigger: { provider: "github", event: "push", connectionId: binding.connectionId },
      steps: [{ type: "action", id: "record-push", action: "recordPush" }],
    },
  });
  await plug.workflows.enable(workflow.id);
  return workflow.id;
}
```

Load `binding` from the App's installation registry after authorizing the actor to use that connection. The [setup factory](/docs/getting-started) configures the signing authority and registers `recordPush`, which returns the trigger event name. Keep implementations in trusted server code and references in the stored definition. The host authorizes workflow authoring before using storage. Delay steps currently fail closed without durable scheduling.
