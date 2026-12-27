import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import {
  requireScope, requireSourceScope,
  type MemoryDelete, type MemoryInsert, type MemoryRelationshipInsert, type MemoryScope, type MemoryUpdate, type StorageAdapter,
} from '../adapter';
import { capturePostgresJson, PostgresAdapter, sourceOpeners } from './adapter';
import * as schema from './schema';

function captureScope(input: MemoryScope): MemoryScope {
  const { tenantId } = input;
  requireScope(tenantId, []);
  const { containerTags: tags } = input;
  // Read by index, as the driver's array encoder does. Validate exactly the tags that will be bound.
  const containerTags = Array.isArray(tags) ? Array.from({ length: tags.length }, (_, index) => tags[index]) : tags;
  requireScope(tenantId, containerTags);
  return { tenantId, containerTags };
}

/** Captures JSON without changing whether the adapter treats metadata as supplied. */
function captureMetadata(metadata: MemoryInsert['metadata']): MemoryInsert['metadata'] {
  return metadata && capturePostgresJson(metadata);
}

function captureFilters(filters: Record<string, unknown>): Record<string, unknown> {
  // The adapter binds one JSON object per entry, so toJSON sees the filter key.
  return Object.fromEntries(Object.entries(filters).map(([key, value]) => [key, capturePostgresJson({ [key]: value })]));
}

function captureInsert(input: MemoryInsert): MemoryInsert {
  const scope = captureScope(input);
  const { id, type, content, embedding, metadata, isLatest, createdAt, updatedAt } = input;
  return { ...scope, id, type, content, embedding: embedding && [...embedding], metadata: captureMetadata(metadata), isLatest, createdAt, updatedAt };
}

function captureRelationship(input: MemoryRelationshipInsert): MemoryRelationshipInsert {
  const scope = captureScope(input);
  const { id, fromId, toId, type, confidence, reasoning, createdAt } = input;
  return { ...scope, id, fromId, toId, type, confidence, reasoning, createdAt };
}

function captureSearch(input: Parameters<StorageAdapter['searchVectors']>[0]): Parameters<StorageAdapter['searchVectors']>[0] {
  const scope = captureScope(input);
  const { embedding, filters, topK, threshold, excludeSources } = input;
  return {
    ...scope, embedding: [...embedding], topK, threshold, excludeSources,
    filters: filters && captureFilters(filters),
  };
}

function captureUpdate(input: MemoryUpdate): MemoryUpdate {
  const scope = captureScope(input);
  const { id, expectedRevision, changes: { content, embedding, metadata, isLatest } } = input;
  return { ...scope, id, expectedRevision, changes: { content, embedding: embedding && [...embedding], metadata: captureMetadata(metadata), isLatest } };
}

function captureDelete(input: MemoryDelete): MemoryDelete {
  const scope = captureScope(input);
  const { id, expectedRevision } = input;
  return { ...scope, id, expectedRevision };
}

/**
 * The storage behind `storage.url`: a PostgresAdapter on a connection that
 * MemoryFn owns. The `postgres` driver, and `drizzle-orm/postgres-js` which
 * imports it, load with the first storage call, so an app that never uses a URL
 * never loads them. A URL that cannot be read fails that call.
 */
export function ownedPostgresStorage(url: string): StorageAdapter {
  let database: PostgresJsDatabase<typeof schema> | undefined;
  let end: (() => Promise<void>) | undefined;
  let opening: Promise<void> | undefined;
  let closed = false;
  const openingCalls = new Set<Promise<unknown>>();

  // Built now, so what it declares is fixed now. It leaves its database untouched until the first query.
  const adapter = new PostgresAdapter(
    new Proxy({} as PostgresJsDatabase<typeof schema>, { get: (_, key) => Reflect.get(database!, key) }),
    async () => { await end?.(); },
  );

  const open = async (): Promise<void> => {
    const [{ default: postgres }, { drizzle }] = await Promise.all([import('postgres'), import('drizzle-orm/postgres-js')]);
    const client = postgres(url);
    database = drizzle(client, { schema });
    end = () => client.end();
  };
  const checkOpen = () => {
    if (closed) throw new Error('MEMORY_STORAGE_CLOSED');
  };
  /** Opens the connection once for all callers. After a failure the next call tries again. */
  const ready = (): Promise<void> => {
    checkOpen();
    return opening ??= open().catch(error => { opening = undefined; throw error; });
  };

  // Source writes already validate and capture their inputs before taking a lock.
  sourceOpeners.set(adapter, () => {
    checkOpen();
    return database ? undefined : ready();
  });

  const duringOpen = <Result>(operation: () => Promise<Result>): Promise<Result> => {
    if (database) return operation();
    const call = operation();
    openingCalls.add(call);
    const remove = () => openingCalls.delete(call);
    void call.then(remove, remove);
    return call;
  };

  const withDatabase = <Result>(operation: () => Promise<Result>): Promise<Result> =>
    duringOpen(() => database ? operation() : ready().then(operation));

  const forward = <Input, Result>(method: (input: Input) => Promise<Result>, capture: (input: Input) => Input) => async (input: Input) => {
    checkOpen();
    const given = database ? input : capture(input);
    return withDatabase(() => method.call(adapter, given));
  };

  return {
    embeddingDimensions: adapter.embeddingDimensions,
    excludesSources: adapter.excludesSources,
    async close() {
      closed = true;
      // Drizzle and postgres.js can defer dispatch after the connection is ready.
      await Promise.allSettled(openingCalls);
      await adapter.close();
    },
    async transaction(operation) {
      checkOpen();
      return withDatabase(() => adapter.transaction(operation));
    },
    insertMemories: forward(adapter.insertMemories, inputs => inputs.map(captureInsert)),
    insertRelationships: forward(adapter.insertRelationships, inputs => inputs.map(captureRelationship)),
    searchVectors: forward(adapter.searchVectors, captureSearch),
    getMemory: forward(adapter.getMemory, input => ({ ...captureScope(input), id: input.id })),
    updateMemory: forward(adapter.updateMemory, captureUpdate),
    async deleteMemory(input) {
      checkOpen();
      // The adapter checks the revision and removes relationships after the row lock.
      const given = captureDelete(input);
      checkOpen();
      return withDatabase(() => adapter.deleteMemory(given));
    },
    getSourceState: forward(adapter.getSourceState, input => requireSourceScope(input).scope),
    async replaceSource(input) {
      checkOpen();
      return duringOpen(() => adapter.replaceSource(input));
    },
    async replaceSourceIfChanged(input) {
      checkOpen();
      return duringOpen(() => adapter.replaceSourceIfChanged(input));
    },
    async deleteSource(input) {
      checkOpen();
      return duringOpen(() => adapter.deleteSource(input));
    },
  };
}
