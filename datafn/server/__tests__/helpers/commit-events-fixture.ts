/**
 * DATA-54 fixture: a made-up mapping from `attachment` records to objects in
 * an external store. Deleting an attachment that names an object enqueues one
 * event naming it, in the deleting write's transaction. (Resolving and
 * delivering those events, and the fake irreversible store, belong to the
 * delivery slice, DATA-109.)
 */
import { expect } from "vitest";
import type { Adapter } from "@superfunctions/db";
import { createDatafnServer } from "../../src/server.js";
import { datafnCommitEventsPlugin } from "../../src/execution/commit-events.js";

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
    track?: <T>(work: Promise<T>) => Promise<T>;
    schema?: unknown;
    rest?: boolean;
    /** Receives the server's log entries (the operator logs). */
    logger?: {
      error(message: string, context?: Record<string, unknown>): void;
      info?(message: string, context?: Record<string, unknown>): void;
    };
  } = {},
) {
  const tenant = options.tenant;
  const track = options.track ?? (<T>(work: Promise<T>) => work);
  const server = await createDatafnServer({
    schema: options.schema ?? cleanupSchema,
    db,
    authorize: async () => true,
    allowUnknownResources: true,
    plugins,
    ...(tenant ? { namespaceProvider: { getNamespace: () => tenant } } : {}),
    ...(options.rest ? { rest: true } : {}),
    ...(options.logger ? { observability: { logger: options.logger } } : {}),
  } as any);
  // Unique per server and run, so servers sharing a database (also one kept
  // between runs) never replay each other's mutations.
  const prefix = `${RUN}-s${++servers}-`;
  let seq = 0;
  // Every request goes through `track`, so a live suite knows it is running.
  const send = (route: string, body: unknown): Promise<{ status: number; body: Json }> => track(request(route, body));
  const request = async (route: string, body: unknown): Promise<{ status: number; body: Json }> => {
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
  return { server, send, mutation, attach, remove, transact, push };
}
