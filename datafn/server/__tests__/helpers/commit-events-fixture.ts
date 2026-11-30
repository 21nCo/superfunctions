/**
 * DATA-54 fixture: a made-up mapping from `attachment` records to objects in
 * an external store, and a fake store whose deletes are irreversible.
 *
 * The drain-mechanics tests use `resolveByReferences`, which only counts
 * references. The application protocol the guide recommends is
 * `resolveOwnedObject` with `attachObject` and `deliverObjectVersion`:
 *
 * - `storedObject` is the application's object registry, one row per upload.
 *   The server mints its id for every upload and never reuses it; the row
 *   holds where the object lives (`storageKey`), the store's version of that
 *   upload and its state (`live` or `retired`). An attachment's `objectId`
 *   names a registry row. Uploading to a storage key again makes a new row
 *   with a new version.
 * - The resolver reads the registry row through the namespace-scoped adapter
 *   (ownership: the object belongs to the event's namespace and is still
 *   live), counts references, and retires the row in the decision's
 *   transaction. A second event for the same object finds it retired and
 *   skips, so retiring is idempotent and scoped to the namespace.
 * - The decision carries the exact version, and the sink deletes only that
 *   version: a later upload to the same storage key survives.
 * - `attachObject`, the reference writer, holds the namespace's commit-event
 *   fence and refuses an object that is not live in its namespace, through
 *   the same namespace-scoped adapter, so no reference reaches an object
 *   between its cleanup decision and its deletion.
 * - The namespace-scoped adapter and these lookups compare identifiers
 *   (namespace, registry id, attachment objectId) with the database's
 *   equality, so ownership and references hold only where that comparison
 *   is exact: on MySQL every such column needs a binary NO PAD collation
 *   (utf8mb4_0900_bin), or its values must come from a set the collation
 *   never folds together (e.g. lowercase ASCII letters, digits and '-', no
 *   trailing spaces): collations can fold case, accents, character width
 *   and trailing spaces. The writer stores the registry row's own id, never
 *   the caller's spelling. The memory adapter and PostgreSQL used here
 *   compare exactly.
 */
import { expect } from "vitest";
import { wrapWithRowLevelNamespace, type Adapter } from "@superfunctions/db";
import { createDatafnServer } from "../../src/server.js";
import {
  datafnCommitEventsPlugin,
  ensureCommitEventTables,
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
        { name: "objectId", type: "string", required: false },
        { name: "noteId", type: "string", required: false },
      ],
    },
    // The application's object registry: one row per upload (see above).
    {
      name: "storedObject",
      version: 1,
      fields: [
        { name: "storageKey", type: "string", required: false },
        { name: "version", type: "string", required: false },
        { name: "state", type: "string", required: false },
      ],
    },
  ],
  relations: [
    { from: "attachment", to: "note", type: "many-one", relation: "note", fkField: "noteId", onDelete: { to: "cascade" } },
  ],
} as any;

/** An object store whose deletes cannot be undone. Replays of an idempotency key are no-ops. */
export class FakeObjectStore {
  readonly objects = new Set<string>();
  readonly logicalDeletions: string[] = [];
  readonly calls: Array<{ objectId: string; idempotencyKey: string }> = [];
  /** The current version of each uploaded storage key: new for every upload. */
  readonly versions = new Map<string, string>();
  /** The current ETag of each storage key: a hash of the content, so the same bytes give the same ETag. */
  readonly etags = new Map<string, string>();
  private readonly applied = new Map<string, string>();
  private uploads = 0;

  constructor(keys: string[] = []) {
    for (const key of keys) this.objects.add(key);
  }

  /** Stores `content` as a new version at `storageKey`, replacing the current one, and returns the version. */
  upload(storageKey: string, content = `content-${this.uploads + 1}`): string {
    const version = `v${++this.uploads}`;
    this.objects.add(storageKey);
    this.versions.set(storageKey, version);
    this.etags.set(storageKey, `etag:${content}`);
    return version;
  }

  async delete(objectId: string, idempotencyKey: string): Promise<void> {
    this.calls.push({ objectId, idempotencyKey });
    if (this.applied.has(idempotencyKey)) return;
    this.applied.set(idempotencyKey, objectId);
    this.objects.delete(objectId);
    this.logicalDeletions.push(objectId);
  }

  /** Deletes `version` at `storageKey` only if it is still the stored one. */
  async deleteVersion(storageKey: string, version: string, idempotencyKey: string): Promise<void> {
    this.calls.push({ objectId: `${storageKey}@${version}`, idempotencyKey });
    if (this.applied.has(idempotencyKey)) return;
    this.applied.set(idempotencyKey, storageKey);
    if (this.versions.get(storageKey) !== version) return;
    this.objects.delete(storageKey);
    this.versions.delete(storageKey);
    this.etags.delete(storageKey);
    this.logicalDeletions.push(`${storageKey}@${version}`);
  }
}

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

/** The application's resolver: clean up only when no attachment references the object. */
export async function resolveByReferences(
  event: DatafnCommitEvent,
  { db }: { db: Adapter },
): Promise<DatafnCommitEventDecision> {
  const objectId = (event.payload as { objectId: string }).objectId;
  const references = await db.findMany({
    model: "attachment",
    where: [{ field: "objectId", operator: "eq", value: objectId }],
    namespace: event.namespace,
  } as any);
  return references.length > 0 ? { action: "skip" } : { action: "cleanup", payload: { objectId } };
}

/** A registry row's fields. */
interface StoredObject {
  id: string;
  storageKey: string;
  version: string;
  state: "live" | "retired";
}

/** The cleanup decision `resolveOwnedObject` records: the exact upload to delete. */
export interface ObjectVersionDecision {
  objectId: string;
  storageKey: string;
  version: string;
}

/**
 * The server's upload path: stores a new version in `store` and registers it
 * under a fresh `objectId` in `namespace`. `db` is namespace-scoped.
 */
export async function uploadObject(
  db: Adapter,
  namespace: string,
  store: FakeObjectStore,
  objectId: string,
  storageKey: string,
  content?: string,
): Promise<string> {
  const version = store.upload(storageKey, content);
  await db.create({
    model: "storedObject",
    data: { id: objectId, storageKey, version, state: "live" },
    namespace,
  } as any);
  return version;
}

/**
 * The application's resolver: checks that the event's namespace owns a live
 * object, that nothing references it there, then retires it and authorizes
 * deleting exactly its version. Runs in the decision's transaction, on the
 * namespace-scoped adapter the drainer was given.
 */
export async function resolveOwnedObject(
  event: DatafnCommitEvent,
  { db }: { db: Adapter },
): Promise<DatafnCommitEventDecision> {
  const objectId = (event.payload as { objectId: string }).objectId;
  const object = (await db.findOne({
    model: "storedObject",
    where: [{ field: "id", operator: "eq", value: objectId }],
    namespace: event.namespace,
  } as any)) as StoredObject | null;
  // Not this namespace's object, or already retired by an earlier event.
  if (!object || object.state !== "live") return { action: "skip" };
  const references = await db.findMany({
    model: "attachment",
    where: [{ field: "objectId", operator: "eq", value: objectId }],
    namespace: event.namespace,
  } as any);
  if (references.length > 0) return { action: "skip" };
  await db.update({
    model: "storedObject",
    where: [{ field: "id", operator: "eq", value: objectId }],
    data: { state: "retired" },
    namespace: event.namespace,
  } as any);
  const decision: ObjectVersionDecision = { objectId, storageKey: object.storageKey, version: object.version };
  return { action: "cleanup", payload: { ...decision } };
}

/** The sink for `resolveOwnedObject`: deletes exactly the authorized version. */
export function deliverObjectVersion(store: FakeObjectStore) {
  return async (event: DatafnAuthorizedCommitEvent, ctx: { idempotencyKey: string }) => {
    const { storageKey, version } = event.decision as unknown as ObjectVersionDecision;
    await store.deleteVersion(storageKey, version, ctx.idempotencyKey);
  };
}

/**
 * The application's reference writer: in one transaction that holds the
 * namespace's commit-event fence, it refuses an object that is not live in
 * `namespace` and otherwise creates the reference. `db` is the same
 * namespace-scoped adapter the drainer uses.
 */
export async function attachObject(db: Adapter, namespace: string, id: string, objectId: string): Promise<void> {
  // The fence tables and row exist only once DataFn needed them; create them first.
  await ensureCommitEventTables(db, namespace);
  await db.transaction(async (trx) => {
    const tx = trx as unknown as Adapter;
    await takeCommitEventFence(tx, namespace);
    const object = (await tx.findOne({
      model: "storedObject",
      where: [{ field: "id", operator: "eq", value: objectId }],
      namespace,
    } as any)) as StoredObject | null;
    if (!object || object.state !== "live") throw new Error(`object ${objectId} is not available`);
    // The registry's own id, not the caller's spelling: a collation that
    // matched OBJECT-A to object-a must not store a reference the resolver's
    // exact check would miss.
    await tx.create({ model: "attachment", data: { id, objectId: object.id }, namespace } as any);
  });
}

/** Row-level namespace isolation as the server applies it, for a drainer's adapter. */
export const namespaced = (db: Adapter): Adapter =>
  wrapWithRowLevelNamespace(db, { enabled: true, columnName: "__ns", mandatory: true });

export function deliverTo(store: FakeObjectStore) {
  return async (event: DatafnAuthorizedCommitEvent, ctx: { idempotencyKey: string }) =>
    store.delete((event.decision as { objectId: string }).objectId, ctx.idempotencyKey);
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
