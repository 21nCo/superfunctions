import type { StorageAdapter } from '../adapter';
import { PostgresAdapter } from './adapter';
import * as schema from './schema';

/** A copy of the plain objects and arrays in `value`; anything else is kept by reference. */
function snapshot<T>(value: T): T {
  if (Array.isArray(value)) return value.map(snapshot) as T;
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, snapshot(field)])) as T;
}

/**
 * The storage behind `storage.url`: a PostgresAdapter on a connection that
 * MemoryFn owns. The `postgres` driver, and `drizzle-orm/postgres-js` which
 * imports it, load with the first storage call, so an app that never uses a URL
 * never loads them. A URL that cannot be read fails that call.
 */
export function ownedPostgresStorage(url: string): StorageAdapter {
  let database: object | undefined;
  let end: (() => Promise<void>) | undefined;
  let opening: Promise<void> | undefined;
  let closed = false;

  // Built now, so what it declares is fixed now. It leaves its database untouched until the first query.
  const adapter = new PostgresAdapter(
    new Proxy({} as any, { get: (_, key) => Reflect.get(database!, key) }),
    async () => { await end?.(); },
  );

  const open = async (): Promise<void> => {
    if (closed) throw new Error('MEMORY_STORAGE_CLOSED');
    const [{ default: postgres }, { drizzle }] = await Promise.all([import('postgres'), import('drizzle-orm/postgres-js')]);
    const client = postgres(url);
    database = drizzle(client, { schema });
    end = () => client.end();
  };
  /** Opens the connection once for all callers. After a failure the next call tries again. */
  const ready = (): Promise<void> => opening ??= open().catch(error => { opening = undefined; throw error; });

  /** The adapter's method behind `ready`. Until the connection is open it works on a copy, so a caller may reuse its input at once. */
  const forward = <Input, Result>(method: (input: Input) => Promise<Result>) => (input: Input): Promise<Result> => {
    if (database) return method.call(adapter, input);
    const given = snapshot(input);
    return ready().then(() => method.call(adapter, given));
  };

  return {
    embeddingDimensions: adapter.embeddingDimensions,
    excludesSources: adapter.excludesSources,
    async close() {
      closed = true;
      // A call that is still opening the connection reports its own failure.
      await opening?.catch(() => {});
      await adapter.close();
    },
    transaction: operation => database ? adapter.transaction(operation) : ready().then(() => adapter.transaction(operation)),
    insertMemories: forward(adapter.insertMemories),
    insertRelationships: forward(adapter.insertRelationships),
    searchVectors: forward(adapter.searchVectors),
    getMemory: forward(adapter.getMemory),
    updateMemory: forward(adapter.updateMemory),
    deleteMemory: forward(adapter.deleteMemory),
    getSourceState: forward(adapter.getSourceState),
    replaceSource: forward(adapter.replaceSource),
    replaceSourceIfChanged: forward(adapter.replaceSourceIfChanged),
    deleteSource: forward(adapter.deleteSource),
  };
}
