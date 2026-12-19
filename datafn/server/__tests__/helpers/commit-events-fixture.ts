import { expect, onTestFinished } from "vitest";
import type { Adapter } from "@superfunctions/db";
import { createDatafnServer } from "../../src/server.js";
import { mutationRoutes } from "./mutation-routes.js";
import { COMMIT_EVENT_OUTBOX_TABLE, datafnCommitEventsPlugin } from "../../src/execution/commit-events.js";

export type Json = Record<string, any>;

export const EVENT_TYPE = "attachment.object-unreferenced";

/** An obviously fake commit-event secret for tests. */
export const TEST_SECRET = "test-commit-event-secret-0000000000000000";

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
    secret: TEST_SECRET,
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
  const routes = mutationRoutes(server, prefix);
  const attach = async (id: string, objectId: string, noteId?: string) => {
    const res = await routes.send("mutation", routes.mutation({
      resource: "attachment",
      operation: "insert",
      id,
      record: { objectId, ...(noteId ? { noteId } : {}) },
    }));
    expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
  };
  const remove = (id: string, resource = "attachment") => routes.remove(id, resource);
  return { ...routes, attach, remove };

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
