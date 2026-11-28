/**
 * DATA-54 fixture: a made-up mapping from `attachment` records to objects in
 * an external store, and a fake store whose deletes are irreversible.
 *
 * Object keys belong to their namespace (each tenant has its own objects),
 * so a resolver reads only the event's namespace. Once a cleanup is
 * authorized the key is retired: `resolveAndRetire` records it in the
 * decision's transaction and `attachUnlessRetired`, a reference writer that
 * holds the commit-event fence, refuses it, so no reference can reach an
 * object between its cleanup decision and its deletion.
 */
import { expect } from "vitest";
import { wrapWithRowLevelNamespace, type Adapter } from "@superfunctions/db";
import { createDatafnServer } from "../../src/server.js";
import {
  datafnCommitEventsPlugin,
  takeCommitEventFence,
  type DatafnAuthorizedCommitEvent,
  type DatafnCommitEvent,
  type DatafnCommitEventDecision,
} from "../../src/execution/commit-events.js";

export type Json = Record<string, any>;

export const EVENT_TYPE = "attachment.object-unreferenced";

export const cleanupSchema = {
  resources: [
    { name: "note", version: 1, fields: [{ name: "title", type: "string", required: false }] },
    {
      name: "attachment",
      version: 1,
      fields: [
        { name: "objectKey", type: "string", required: false },
        { name: "noteId", type: "string", required: false },
      ],
    },
    // A retired object key (the record id); never referenced again.
    { name: "retiredObject", version: 1, fields: [{ name: "eventId", type: "string", required: false }] },
  ],
  relations: [
    { from: "attachment", to: "note", type: "many-one", relation: "note", fkField: "noteId", onDelete: { to: "cascade" } },
  ],
} as any;

/** An object store whose deletes cannot be undone. Replays of an idempotency key are no-ops. */
export class FakeObjectStore {
  readonly objects = new Set<string>();
  readonly logicalDeletions: string[] = [];
  readonly calls: Array<{ objectKey: string; idempotencyKey: string }> = [];
  private readonly applied = new Map<string, string>();

  constructor(keys: string[] = []) {
    for (const key of keys) this.objects.add(key);
  }

  async delete(objectKey: string, idempotencyKey: string): Promise<void> {
    this.calls.push({ objectKey, idempotencyKey });
    if (this.applied.has(idempotencyKey)) return;
    this.applied.set(idempotencyKey, objectKey);
    this.objects.delete(objectKey);
    this.logicalDeletions.push(objectKey);
  }
}

/** Enqueues one event per deleted attachment that names an object. */
export function attachmentCleanupPlugin(onDelete?: (record: Record<string, unknown>) => void | Promise<void>) {
  return datafnCommitEventsPlugin({
    resources: ["attachment"],
    async onDelete(ctx) {
      await onDelete?.(ctx.record);
      const objectKey = ctx.record.objectKey;
      if (typeof objectKey !== "string") return;
      await ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: { objectKey } });
    },
  });
}

/** The application's resolver: clean up only when no attachment references the object. */
export async function resolveByReferences(
  event: DatafnCommitEvent,
  { db }: { db: Adapter },
): Promise<DatafnCommitEventDecision> {
  const objectKey = (event.payload as { objectKey: string }).objectKey;
  const references = await db.findMany({
    model: "attachment",
    where: [{ field: "objectKey", operator: "eq", value: objectKey }],
    namespace: event.namespace,
  } as any);
  return references.length > 0 ? { action: "skip" } : { action: "cleanup", payload: { objectKey } };
}

/**
 * `resolveByReferences`, and on a cleanup decision also retires the key in the
 * decision's transaction, so a fenced reference writer can refuse it.
 */
export async function resolveAndRetire(
  event: DatafnCommitEvent,
  ctx: { db: Adapter },
): Promise<DatafnCommitEventDecision> {
  const decision = await resolveByReferences(event, ctx);
  if (decision.action === "cleanup") {
    const objectKey = (event.payload as { objectKey: string }).objectKey;
    await ctx.db.create({ model: "retiredObject", data: { id: objectKey, eventId: event.id }, namespace: event.namespace } as any);
  }
  return decision;
}

/**
 * The application's reference writer for a client-named object key: in one
 * transaction that holds the namespace's commit-event fence, it refuses a
 * retired key and otherwise creates the reference.
 */
export async function attachUnlessRetired(db: Adapter, namespace: string, id: string, objectKey: string): Promise<void> {
  await db.transaction(async (trx) => {
    const tx = trx as unknown as Adapter;
    await takeCommitEventFence(tx, namespace);
    const retired = await tx.findOne({
      model: "retiredObject",
      where: [{ field: "id", operator: "eq", value: objectKey }],
      namespace,
    } as any);
    if (retired) throw new Error(`object ${objectKey} is retired`);
    await tx.create({ model: "attachment", data: { id, objectKey }, namespace } as any);
  });
}

/** Row-level namespace isolation as the server applies it, for a drainer's adapter. */
export const namespaced = (db: Adapter): Adapter =>
  wrapWithRowLevelNamespace(db, { enabled: true, columnName: "__ns", mandatory: true });

export function deliverTo(store: FakeObjectStore) {
  return async (event: DatafnAuthorizedCommitEvent, ctx: { idempotencyKey: string }) =>
    store.delete((event.decision as { objectKey: string }).objectKey, ctx.idempotencyKey);
}

let servers = 0;
const RUN = `${process.pid}-${Date.now()}`;

export async function serveCleanup(
  db: Adapter,
  plugins: unknown[] = [attachmentCleanupPlugin()],
  options: { tenant?: string } = {},
) {
  const tenant = options.tenant;
  const server = await createDatafnServer({
    schema: cleanupSchema,
    db,
    authorize: async () => true,
    allowUnknownResources: true,
    plugins,
    ...(tenant ? { namespaceProvider: { getNamespace: () => tenant } } : {}),
  } as any);
  // Unique per server and run, so servers sharing a database (also one kept
  // between runs) never replay each other's mutations.
  const prefix = `${RUN}-s${++servers}-`;
  let seq = 0;
  const send = async (route: string, body: unknown): Promise<{ status: number; body: Json }> => {
    const res = await server.router.handle(
      new Request(`http://localhost/datafn/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Json };
  };
  const mutation = (fields: Json) => ({ version: 1, clientId: "c", mutationId: `${prefix}m${++seq}`, ...fields });
  const attach = async (id: string, objectKey: string, noteId?: string) => {
    const res = await send("mutation", mutation({
      resource: "attachment",
      operation: "insert",
      id,
      record: { objectKey, ...(noteId ? { noteId } : {}) },
    }));
    expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
  };
  const remove = (id: string, resource = "attachment") =>
    send("mutation", mutation({ resource, operation: "delete", id }));
  const transact = (steps: Json[], atomic = true) =>
    send("transact", { atomic, steps: steps.map((step) => ({ mutation: mutation(step) })) });
  const push = (mutations: Json[]) => {
    const clientId = "client:push";
    return send("push", {
      clientId,
      mutations: mutations.map((fields) => ({ version: 1, clientId, mutationId: `${prefix}p${++seq}`, ...fields })),
    });
  };
  return { server, send, mutation, attach, remove, transact, push };
}
