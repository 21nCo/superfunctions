import { expect, onTestFinished } from "vitest";
import type { Adapter } from "@superfunctions/db";
import { createDatafnServer } from "../../src/server.js";
import { COMMIT_EVENT_OUTBOX_TABLE, datafnCommitEventsPlugin } from "../../src/execution/commit-events.js";

export type Json = Record<string, any>;

export const EVENT_TYPE = "attachment.object-unreferenced";

export const cleanupSchema = {
  resources: [
    { name: "note", version: 1, fields: [{ name: "title", type: "string", required: false }] },
    {
      name: "attachment",
      version: 1,
      fields: [
        { name: "objectId", type: "string", required: false },
        { name: "noteId", type: "string", required: false },
      ],
    },
  ],
  relations: [
    { from: "attachment", to: "note", type: "many-one", relation: "note", fkField: "noteId", onDelete: { to: "cascade" } },
  ],
} as any;

/** Enqueues one event per deleted attachment that names an object. */
export function attachmentCleanupPlugin(onDelete?: (record: Record<string, unknown>) => void | Promise<void>) {
  return datafnCommitEventsPlugin({
    resources: ["attachment"],
    async onDelete(ctx) {
      await onDelete?.(ctx.record);
      const objectId = ctx.record.objectId;
      if (typeof objectId !== "string") return;
      await ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: { objectId } });
    },
  });
}

let servers = 0;
const RUN = `${process.pid}-${Date.now()}`;

export async function serveCleanup(
  db: Adapter,
  plugins: unknown[] = [attachmentCleanupPlugin()],
  options: {
    tenant?: string;
    schema?: unknown;
  } = {},
) {
  const tenant = options.tenant;
  const server = await createDatafnServer({
    schema: options.schema ?? cleanupSchema,
    db,
    authorize: async () => true,
    allowUnknownResources: true,
    plugins,
    ...(tenant ? { namespaceProvider: { getNamespace: () => tenant } } : {}),
  } as any);
  onTestFinished(() => server.close());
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
  const attach = async (id: string, objectId: string, noteId?: string) => {
    const res = await send("mutation", mutation({
      resource: "attachment",
      operation: "insert",
      id,
      record: { objectId, ...(noteId ? { noteId } : {}) },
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
  return { send, mutation, attach, remove, transact, push };
}

export async function commitEvents(db: Adapter) {
  return db.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, []);
}

/** Observe or replace model reads inside the write transaction. */
export function interceptTransactionReads(
  db: Adapter,
  onRows: (model: string, rows: Record<string, unknown>[]) => Promise<Record<string, unknown>[]>,
): Adapter {
  return new Proxy(db, {
    get(target, key) {
      if (key !== "transaction") return Reflect.get(target, key, target);
      return (run: (tx: Adapter) => Promise<unknown>, options: Parameters<Adapter["transaction"]>[1]) =>
        target.transaction((tx) => run(new Proxy(tx as unknown as Adapter, {
          get(transaction, property) {
            if (property !== "findMany") return Reflect.get(transaction, property, transaction);
            return async (params: Parameters<Adapter["findMany"]>[0]) =>
              onRows(params.model, await transaction.findMany(params));
          },
        })), options);
    },
  });
}
