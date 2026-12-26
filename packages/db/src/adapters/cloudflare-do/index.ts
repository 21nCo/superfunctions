import type {
  AtomicKVStoreAdapter,
  FencedIndexedDirectoryMutation,
  FencedIndexedDirectoryResult,
  FencedIndexedDirectoryStoreAdapter,
  IndexedDirectoryRecord,
  ProvisionableStoreAdapter,
  StoreProvisioningPlan,
} from '../../adapter/types.js';
import { directoryFenceDecision, legacyIndexPlan, snapshotMutation, type DirectoryFence } from '../../adapter/directory-fence.js';

export interface CloudflareDurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): CloudflareDurableObjectStub;
}

export interface CloudflareDurableObjectStub {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

interface DirectoryObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list?<T>(options: { prefix: string; limit: number; startAfter?: string }): Promise<Map<string, T>>;
}

export interface DurableObjectStateLike {
  storage: DirectoryObjectStorage & {
    transaction?<T>(callback: (txn: DirectoryObjectStorage) => Promise<T>): Promise<T>;
  };
}

interface StoredDirectoryEntry {
  record: IndexedDirectoryRecord;
  expiresAt?: number;
}

export interface CloudflareDurableObjectStoreOptions {
  bindingName?: string;
  objectName?: string;
  objectNamePrefix?: string;
  path?: string;
}

type StoreRequest =
  | { operation: 'kv.get'; key: string }
  | { operation: 'kv.set'; key: string; value: string; ttlSeconds?: number }
  | { operation: 'kv.setIfAbsent'; key: string; value: string; ttlSeconds?: number }
  | { operation: 'kv.compareAndSet'; key: string; expected: string | null; value: string; ttlSeconds?: number }
  | { operation: 'kv.delete'; key: string }
  | { operation: 'kv.incr'; key: string; by?: number; ttlSeconds?: number }
  | { operation: 'directory.get'; key: string }
  | { operation: 'directory.put'; record: IndexedDirectoryRecord }
  | { operation: 'directory.putIfAbsent'; record: IndexedDirectoryRecord }
  | { operation: 'directory.update'; record: IndexedDirectoryRecord }
  | { operation: 'directory.delete'; key: string }
  | { operation: 'directory.mutateFenced'; input: FencedIndexedDirectoryMutation }
  | { operation: 'directory.query'; index: string; value: string; limit?: number; cursor?: string };

type StoreResponse<T> = { ok: true; data: T } | { ok: false; error: { message: string } };

export function cloudflareDurableObjectStoreProvisioningPlan(
  options: CloudflareDurableObjectStoreOptions = {},
): StoreProvisioningPlan {
  const bindingName = options.bindingName ?? 'SUPERFUNCTIONS_STORES';
  return {
    id: `cloudflare-do:${bindingName}`,
    provider: 'cloudflare-do',
    resources: [
      {
        type: 'durable-object-class',
        name: 'SuperfunctionsStoresDurableObject',
        className: 'SuperfunctionsStoresDurableObject',
      },
      {
        type: 'durable-object-binding',
        name: bindingName,
        binding: bindingName,
        className: 'SuperfunctionsStoresDurableObject',
      },
    ],
    notes: [
      'Export SuperfunctionsStoresDurableObject from the Worker entrypoint.',
      'Bind the class as a Durable Object namespace and pass that binding to the adapter.',
      `Object name: ${options.objectName ?? `${options.objectNamePrefix ?? ''}superfunctions-stores`}`,
      `Request path: ${options.path ?? '/stores'}`,
    ],
  };
}

export function cloudflareDurableObjectAtomicKVStore(
  namespace: CloudflareDurableObjectNamespace,
  options: CloudflareDurableObjectStoreOptions = {},
): AtomicKVStoreAdapter & ProvisionableStoreAdapter {
  return {
    getProvisioningPlan() {
      return cloudflareDurableObjectStoreProvisioningPlan(options);
    },
    get(key) {
      return call(namespace, options, { operation: 'kv.get', key });
    },
    set(input) {
      return call(namespace, options, { operation: 'kv.set', ...input });
    },
    setIfAbsent(input) {
      return call(namespace, options, { operation: 'kv.setIfAbsent', ...input });
    },
    compareAndSet(input) {
      return call(namespace, options, { operation: 'kv.compareAndSet', ...input });
    },
    delete(key) {
      return call(namespace, options, { operation: 'kv.delete', key });
    },
    incr(input) {
      return call(namespace, options, { operation: 'kv.incr', ...input });
    },
    async isHealthy() {
      return true;
    },
  };
}

export function cloudflareDurableObjectIndexedDirectoryStore(
  namespace: CloudflareDurableObjectNamespace,
  options: CloudflareDurableObjectStoreOptions = {},
): FencedIndexedDirectoryStoreAdapter & ProvisionableStoreAdapter {
  return {
    getProvisioningPlan() {
      return cloudflareDurableObjectStoreProvisioningPlan(options);
    },
    get(key) {
      return call(namespace, options, { operation: 'directory.get', key });
    },
    put(record) {
      return call(namespace, options, { operation: 'directory.put', record });
    },
    putIfAbsent(record) {
      return call(namespace, options, { operation: 'directory.putIfAbsent', record });
    },
    update(record) {
      return call(namespace, options, { operation: 'directory.update', record });
    },
    delete(key) {
      return call(namespace, options, { operation: 'directory.delete', key });
    },
    async mutateFenced(input) {
      const result = await call<FencedIndexedDirectoryResult>(namespace, options, {
        operation: 'directory.mutateFenced', input: snapshotMutation(input).mutation,
      });
      // An object that runs an older version answers an unknown operation with success and no result.
      if (!['applied', 'replayed', 'stale'].includes(result)) {
        throw new Error('The Durable Object did not confirm the fenced directory mutation; it may run an older version');
      }
      return result;
    },
    query(input) {
      return call(namespace, options, { operation: 'directory.query', ...input });
    },
  };
}

export const createCloudflareDurableObjectAtomicKVStore = cloudflareDurableObjectAtomicKVStore;
export const createCloudflareDurableObjectIndexedDirectoryStore = cloudflareDurableObjectIndexedDirectoryStore;

export class SuperfunctionsStoresDurableObject {
  private readonly state: DurableObjectStateLike;

  constructor(state: DurableObjectStateLike) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return json({ ok: false, error: { message: 'Method not allowed' } }, 405);
    }
    const body = await request.json().catch(() => null) as StoreRequest | null;
    if (!body) {
      return json({ ok: false, error: { message: 'Invalid JSON body' } }, 400);
    }
    try {
      const { storage } = this.state;
      if (body.operation === 'directory.mutateFenced' && !storage.transaction) {
        throw new Error('Fenced directory mutations require transactional Durable Object storage');
      }
      // Ordinary directory reads can write during TTL expiry and index cleanup.
      const data = body.operation.startsWith('directory.') && storage.transaction
        ? await storage.transaction((txn) => this.handle(body, txn))
        : await this.handle(body, storage);
      return json({ ok: true, data });
    } catch (error) {
      return json({
        ok: false,
        error: { message: error instanceof Error ? error.message : 'Durable Object store failed' },
      }, 500);
    }
  }

  private async handle(body: StoreRequest, storage: DirectoryObjectStorage): Promise<unknown> {
    switch (body.operation) {
      case 'kv.get':
        return this.readKV(body.key);
      case 'kv.set':
        await this.writeKV(body.key, body.value, body.ttlSeconds);
        return null;
      case 'kv.setIfAbsent': {
        const existing = await this.readKV(body.key);
        if (existing !== null) return { inserted: false, existing };
        await this.writeKV(body.key, body.value, body.ttlSeconds);
        return { inserted: true };
      }
      case 'kv.compareAndSet': {
        const existing = await this.readKV(body.key);
        if (existing !== body.expected) {
          return { updated: false, ...(existing === null ? {} : { existing }) };
        }
        await this.writeKV(body.key, body.value, body.ttlSeconds);
        return { updated: true };
      }
      case 'kv.delete':
        await this.state.storage.delete(kvKey(body.key));
        return null;
      case 'kv.incr': {
        const current = Number(await this.readKV(body.key) ?? '0');
        const value = current + (body.by ?? 1);
        await this.writeKV(body.key, String(value), body.ttlSeconds);
        return { value };
      }
      case 'directory.get':
        return readDirectoryRecord(storage, body.key);
      case 'directory.put':
        await writeDirectoryRecord(storage, body.record);
        return null;
      case 'directory.putIfAbsent': {
        const existing = await readDirectoryRecord(storage, body.record.key);
        if (existing) return { inserted: false, existing };
        await writeDirectoryRecord(storage, body.record);
        return { inserted: true };
      }
      case 'directory.update':
        await writeDirectoryRecord(storage, body.record);
        return body.record;
      case 'directory.delete':
        await deleteDirectoryRecord(storage, body.key);
        return null;
      case 'directory.mutateFenced': {
        const { mutation: input, fence: next } = snapshotMutation(body.input);
        const key = `directory:fence:${input.key}`;
        const current = await storage.get<DirectoryFence>(key);
        const decision = directoryFenceDecision(current, next);
        if (decision) return decision;
        const hasRecord = await storage.get(directoryKey(input.key)) !== undefined;
        const { discover, deferred } = legacyIndexPlan(current, input, hasRecord);
        if (input.record) {
          await writeDirectoryRecord(storage, input.record);
        } else {
          await deleteDirectoryRecord(storage, input.key);
        }
        if (discover) await removeLegacyIndexes(storage, input.key);
        await storage.put(key, { ...next, ...deferred });
        return 'applied';
      }
      case 'directory.query':
        return queryDirectory(storage, body.index, body.value, body.limit, body.cursor);
    }
  }

  private async readKV(key: string): Promise<string | null> {
    const entry = await this.state.storage.get<{ value: string; expiresAt?: number }>(kvKey(key));
    if (!entry) return null;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      await this.state.storage.delete(kvKey(key));
      return null;
    }
    return entry.value;
  }

  private async writeKV(key: string, value: string, ttlSeconds?: number): Promise<void> {
    await this.state.storage.put(kvKey(key), {
      value,
      ...(ttlSeconds && ttlSeconds > 0 ? { expiresAt: Date.now() + ttlSeconds * 1000 } : {}),
    });
  }
}

async function readDirectoryRecord(storage: DirectoryObjectStorage, key: string): Promise<IndexedDirectoryRecord | null> {
  const stored = await storage.get<StoredDirectoryEntry | IndexedDirectoryRecord>(
    directoryKey(key),
  );
  if (!stored) return null;

  const entry = isStoredDirectoryEntry(stored)
    ? stored
    : {
        record: stored,
        ...(stored.ttlSeconds && stored.ttlSeconds > 0
          ? { expiresAt: Date.now() + stored.ttlSeconds * 1000 }
          : {}),
      };
  if (!isStoredDirectoryEntry(stored)) {
    // Older deployments stored the record directly. Preserve it while
    // migrating TTL-bearing records to the expiration-aware envelope.
    await storage.put<StoredDirectoryEntry>(directoryKey(key), entry);
  }
  if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
    await removeIndexes(storage, entry.record);
    await storage.delete(directoryKey(key));
    return null;
  }
  return entry.record;
}

async function writeDirectoryRecord(storage: DirectoryObjectStorage, record: IndexedDirectoryRecord): Promise<void> {
  const existing = await readDirectoryRecord(storage, record.key);
  if (existing) await removeIndexes(storage, existing);
  await storage.put<StoredDirectoryEntry>(directoryKey(record.key), {
    record,
    ...(record.ttlSeconds && record.ttlSeconds > 0
      ? { expiresAt: Date.now() + record.ttlSeconds * 1000 }
      : {}),
  });
  await addIndexes(storage, record);
}

async function deleteDirectoryRecord(storage: DirectoryObjectStorage, key: string): Promise<void> {
  const existing = await readDirectoryRecord(storage, key);
  if (existing) await removeIndexes(storage, existing);
  await storage.delete(directoryKey(key));
}

async function queryDirectory(
  storage: DirectoryObjectStorage,
  index: string,
  value: string,
  limit?: number,
  cursor?: string,
): Promise<{ records: IndexedDirectoryRecord[]; cursor?: string }> {
  const queriedIndexKey = indexKey(index, value);
  const keys = await storage.get<string[]>(queriedIndexKey) ?? [];
  const candidates: Array<{ key: string; record: IndexedDirectoryRecord | null }> = [];
  for (const key of keys) {
    candidates.push({ key, record: await readDirectoryRecord(storage, key) });
  }
  const liveRecords: IndexedDirectoryRecord[] = [];
  const liveKeys: string[] = [];
  for (const { key, record } of candidates) {
    if (!record) continue;
    const matches = normalizeIndexValues(record.indexes?.[index]).includes(value);
    if (matches) liveRecords.push(record);
    // Distinct logical indexes can share a physical key.
    if (matches || Object.entries(record.indexes ?? {}).some(([name, values]) =>
      normalizeIndexValues(values).some((entry) => indexKey(name, entry) === queriedIndexKey),
    )) liveKeys.push(key);
  }
  if (liveKeys.length !== keys.length) {
    await writeIndexMembers(storage, queriedIndexKey, liveKeys);
  }
  const start = cursor ? Number(cursor) : 0;
  const count = limit ?? liveRecords.length;
  const records = liveRecords.slice(start, start + count);
  const next = start + count < liveRecords.length ? String(start + count) : undefined;
  return { records, ...(next ? { cursor: next } : {}) };
}

async function addIndexes(storage: DirectoryObjectStorage, record: IndexedDirectoryRecord): Promise<void> {
  for (const [name, values] of Object.entries(record.indexes ?? {})) {
    for (const value of normalizeIndexValues(values)) {
      const key = indexKey(name, value);
      const existing = await storage.get<string[]>(key) ?? [];
      if (!existing.includes(record.key)) {
        await storage.put(key, [...existing, record.key]);
      }
    }
  }
}

async function removeIndexes(storage: DirectoryObjectStorage, record: IndexedDirectoryRecord): Promise<void> {
  for (const [name, values] of Object.entries(record.indexes ?? {})) {
    for (const value of normalizeIndexValues(values)) {
      const key = indexKey(name, value);
      const existing = await storage.get<string[]>(key) ?? [];
      await writeIndexMembers(storage, key, existing.filter((entry) => entry !== record.key));
    }
  }
}

async function removeLegacyIndexes(storage: DirectoryObjectStorage, key: string): Promise<void> {
  if (!storage.list) {
    throw new Error('Removing legacy directory indexes requires Durable Object storage that supports list');
  }
  const limit = 128;
  let startAfter: string | undefined;
  for (;;) {
    const page = await storage.list<string[]>({
      prefix: indexKeyPrefix,
      limit,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    for (const [index, members] of page) {
      startAfter = index;
      if (members.includes(key)) {
        await writeIndexMembers(storage, index, members.filter((entry) => entry !== key));
      }
    }
    if (page.size < limit) return;
  }
}

async function writeIndexMembers(storage: DirectoryObjectStorage, key: string, members: string[]): Promise<void> {
  if (members.length === 0) {
    await storage.delete(key);
  } else {
    await storage.put(key, members);
  }
}

async function call<T>(
  namespace: CloudflareDurableObjectNamespace,
  options: CloudflareDurableObjectStoreOptions,
  body: StoreRequest,
): Promise<T> {
  const objectName = options.objectName ?? `${options.objectNamePrefix ?? ''}superfunctions-stores`;
  const stub = namespace.get(namespace.idFromName(objectName));
  const response = await stub.fetch(`https://superfunctions-stores.local${options.path ?? '/stores'}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null) as StoreResponse<T> | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new Error(payload && payload.ok === false ? payload.error.message : `Cloudflare Durable Object store returned ${response.status}`);
  }
  return payload.data;
}

function normalizeIndexValues(value: string | readonly string[] | null | undefined): string[] {
  if (Array.isArray(value)) return value.filter((entry) => entry.length > 0);
  return typeof value === 'string' && value.length > 0 ? [value] : [];
}

function isStoredDirectoryEntry(
  value: StoredDirectoryEntry | IndexedDirectoryRecord,
): value is StoredDirectoryEntry {
  return 'record' in value && Boolean(value.record);
}

function kvKey(key: string): string {
  return `kv:${key}`;
}

function directoryKey(key: string): string {
  return `directory:record:${key}`;
}

const indexKeyPrefix = 'directory:index:';

function indexKey(index: string, value: string): string {
  return `${indexKeyPrefix}${index}:${value}`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
