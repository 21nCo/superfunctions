import type {
  AtomicKVStoreAdapter,
  FencedIndexedDirectoryStoreAdapter,
  IndexedDirectoryRecord,
  ProvisionableStoreAdapter,
  StoreProvisioningPlan,
} from '../../adapter/types.js';
import { directoryFence, directoryFenceDecision, legacyIndexPlan, type DirectoryFence } from '../../adapter/directory-fence.js';

export interface RedisCommandClient {
  sendCommand(command: string[]): Promise<unknown>;
}

export interface RedisStoreOptions {
  prefix?: string;
}

interface RedisDirectoryFence extends DirectoryFence {
  indexKeys?: string[];
}

// Validate key types and permissions before mutating: Redis does not roll back script errors.
const MUTATE_DIRECTORY = `
if (redis.call('GET', KEYS[1]) or '') ~= ARGV[1]
    or (redis.call('GET', KEYS[2]) or '') ~= ARGV[2] then return 0 end
local recordWrite = {'DEL', KEYS[1]}
if ARGV[3] ~= '' then
  recordWrite = {'SET', KEYS[1], ARGV[3]}
  if ARGV[4] ~= '' then
    table.insert(recordWrite, 'EX')
    table.insert(recordWrite, ARGV[4])
  end
end
if not redis.acl_check_cmd(unpack(recordWrite))
    or not redis.acl_check_cmd('SET', KEYS[2], ARGV[7]) then
  return redis.error_reply('NOPERM directory record or fence write')
end
local lastOldIndex = 2 + tonumber(ARGV[5])
for i = 3, #KEYS do
  local kind = redis.call('TYPE', KEYS[i]).ok
  if kind ~= 'set' and kind ~= 'none' then return redis.error_reply('Invalid directory index type') end
  local command = i <= lastOldIndex and 'SREM' or 'SADD'
  if not redis.acl_check_cmd(command, KEYS[i], ARGV[6]) then
    return redis.error_reply('NOPERM directory index write')
  end
end
redis.call(unpack(recordWrite))
for i = 3, lastOldIndex do redis.call('SREM', KEYS[i], ARGV[6]) end
for i = lastOldIndex + 1, #KEYS do redis.call('SADD', KEYS[i], ARGV[6]) end
redis.call('SET', KEYS[2], ARGV[7])
return 1
`;

const PRUNE_DIRECTORY_INDEX = `
for i = 2, #KEYS do
  local j = 2 * i - 3
  if (redis.call('GET', KEYS[i]) or '') == ARGV[j + 1] then
    redis.call('SREM', KEYS[1], ARGV[j])
  end
end
return 1
`;

// A keyed script routes every scan page to the shard that holds the directory's hash slot.
const SCAN_DIRECTORY_INDEXES = "return redis.call('SCAN', ARGV[1], 'MATCH', ARGV[2], 'COUNT', 1000, 'TYPE', 'set')";

export function redisStoreProvisioningPlan(options: RedisStoreOptions = {}): StoreProvisioningPlan {
  return {
    id: `redis:${options.prefix ?? 'default'}`,
    provider: 'redis',
    resources: [],
    notes: [
      'Redis and Valkey do not require schema provisioning.',
      'Provision a Redis-compatible endpoint and pass a command client to the adapter.',
      `Key prefix: ${options.prefix ?? '(none)'}`,
    ],
  };
}

export function redisAtomicKVStore(
  client: RedisCommandClient,
  options: RedisStoreOptions = {},
): AtomicKVStoreAdapter & ProvisionableStoreAdapter {
  const prefix = options.prefix ?? '';

  return {
    getProvisioningPlan() {
      return redisStoreProvisioningPlan(options);
    },
    async get(key) {
      const value = await command(client, ['GET', toKey(prefix, key)]);
      return typeof value === 'string' ? value : value == null ? null : String(value);
    },
    async set(input) {
      const args = ['SET', toKey(prefix, input.key), input.value];
      if (input.ttlSeconds && input.ttlSeconds > 0) {
        args.push('EX', String(Math.floor(input.ttlSeconds)));
      }
      await command(client, args);
    },
    async setIfAbsent(input) {
      const args = ['SET', toKey(prefix, input.key), input.value, 'NX'];
      if (input.ttlSeconds && input.ttlSeconds > 0) {
        args.push('EX', String(Math.floor(input.ttlSeconds)));
      }
      const result = await command(client, args);
      if (result === 'OK') {
        return { inserted: true };
      }
      const existing = await this.get(input.key);
      return { inserted: false, ...(existing === null ? {} : { existing }) };
    },
    async compareAndSet(input) {
      const script = [
        'local current = redis.call("GET", KEYS[1])',
        'local expected = ARGV[2]',
        'if ARGV[1] == "1" then expected = false end',
        'if current ~= expected then return {0, current} end',
        'redis.call("SET", KEYS[1], ARGV[3])',
        'if ARGV[4] ~= "" then redis.call("EXPIRE", KEYS[1], tonumber(ARGV[4])) end',
        'return {1, current}',
      ].join('\n');
      const expectedIsNull = input.expected === null ? '1' : '0';
      const expected = input.expected ?? '';
      const ttl = input.ttlSeconds && input.ttlSeconds > 0 ? String(Math.floor(input.ttlSeconds)) : '';
      const result = await command(client, [
        'EVAL',
        script,
        '1',
        toKey(prefix, input.key),
        expectedIsNull,
        expected,
        input.value,
        ttl,
      ]);
      const values = Array.isArray(result) ? result : [];
      const updated = Number(values[0]) === 1;
      const existing = typeof values[1] === 'string' ? values[1] : null;
      return { updated, ...(existing === null ? {} : { existing }) };
    },
    async delete(key) {
      await command(client, ['DEL', toKey(prefix, key)]);
    },
    async incr(input) {
      const value = Number(await command(client, ['INCRBY', toKey(prefix, input.key), String(input.by ?? 1)]));
      if (input.ttlSeconds && input.ttlSeconds > 0) {
        await command(client, ['EXPIRE', toKey(prefix, input.key), String(Math.floor(input.ttlSeconds))]);
      }
      return { value };
    },
    async isHealthy() {
      const value = await command(client, ['PING']);
      return value === 'PONG' || value === 'pong' || value === true;
    },
  };
}

export function redisIndexedDirectoryStore(
  client: RedisCommandClient,
  options: RedisStoreOptions = {},
): FencedIndexedDirectoryStoreAdapter & ProvisionableStoreAdapter {
  const prefix = options.prefix ?? '';
  const readRaw = async (key: string) => {
    const value = await command(client, ['GET', recordKey(prefix, key)]);
    return typeof value === 'string' ? value : null;
  };

  return {
    getProvisioningPlan() {
      return redisStoreProvisioningPlan(options);
    },
    async get(key) {
      const value = await readRaw(key);
      return value === null ? null : parseRecord(value);
    },
    async put(record) {
      const existing = await this.get(record.key);
      if (existing) {
        await removeIndexEntries(client, prefix, existing);
      }
      await writeRecord(client, prefix, record);
    },
    async putIfAbsent(record) {
      const result = await command(client, ['SET', recordKey(prefix, record.key), JSON.stringify(record), 'NX']);
      if (result !== 'OK') {
        const existing = await this.get(record.key);
        return { inserted: false, ...(existing ? { existing } : {}) };
      }
      if (record.ttlSeconds && record.ttlSeconds > 0) {
        await command(client, ['EXPIRE', recordKey(prefix, record.key), String(Math.floor(record.ttlSeconds))]);
      }
      await addIndexEntries(client, prefix, record);
      return { inserted: true };
    },
    async update(record) {
      await this.put(record);
      return record;
    },
    async delete(key) {
      const existing = await this.get(key);
      if (existing) {
        await removeIndexEntries(client, prefix, existing);
      }
      await command(client, ['DEL', recordKey(prefix, key)]);
    },
    async mutateFenced(input) {
      const next = directoryFence(input);
      const recordStorageKey = recordKey(prefix, input.key);
      const fenceStorageKey = `${prefix}dir:fence:${input.key}`;
      const newIndexes = directoryIndexKeys(prefix, input.record);
      const recordJson = input.record ? JSON.stringify(input.record) : '';
      const ttl = input.record?.ttlSeconds;
      if (ttl !== undefined && ttl > 0 && !Number.isSafeInteger(Math.ceil(ttl))) {
        throw new Error('Invalid Redis directory TTL');
      }
      const expiration = ttl && ttl > 0 ? String(Math.max(1, Math.floor(ttl))) : '';
      let discovered: string[] | undefined;
      for (let attempt = 0; attempt < 8; attempt++) {
        const pair = await command(client, ['MGET', recordStorageKey, fenceStorageKey]);
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Invalid Redis directory snapshot');
        const [rawRecord, rawFence] = pair as [string | null, string | null];
        const current: RedisDirectoryFence | undefined = rawFence === null ? undefined : JSON.parse(rawFence);
        const decision = directoryFenceDecision(current, next);
        if (decision) return decision;
        const { discover, deferred } = legacyIndexPlan(current, input, rawRecord !== null);
        // Only fenced writers can race this, and they track their own indexes in
        // the fence, so the result stays valid when the CAS below has to retry.
        if (discover) discovered ??= await findLegacyDirectoryIndexes(client, prefix, recordStorageKey, input.key);
        const oldIndexes = new Set([
          ...(current
            ? current.indexKeys ?? []
            : directoryIndexKeys(prefix, rawRecord === null ? null : parseRecord(rawRecord))),
          ...(discover ? discovered ?? [] : []),
        ]);
        const removed = [...oldIndexes].filter((key) => !newIndexes.includes(key));
        const stored: RedisDirectoryFence = {
          ...next,
          ...deferred,
          ...(newIndexes.length ? { indexKeys: newIndexes } : {}),
        };
        const keys = [recordStorageKey, fenceStorageKey, ...removed, ...newIndexes];
        const result = await command(client, [
          'EVAL', MUTATE_DIRECTORY, String(keys.length), ...keys,
          rawRecord ?? '', rawFence ?? '', recordJson, expiration,
          String(removed.length), input.key, JSON.stringify(stored),
        ]);
        if (result === 1) return 'applied';
        if (result !== 0) throw new Error('Invalid Redis directory mutation result');
      }
      throw new Error('Redis fenced directory mutation did not settle after concurrent writes');
    },
    async query(input) {
      const queriedIndexKey = indexKey(prefix, input.index, input.value);
      const keys = await command(client, ['SMEMBERS', queriedIndexKey]);
      const allKeys = Array.isArray(keys) ? keys.map(String) : [];
      const entries = await Promise.all(allKeys.map(async (key) => ({ key, raw: await readRaw(key) })));
      const stale: typeof entries = [];
      const liveRecords: IndexedDirectoryRecord[] = [];
      for (const entry of entries) {
        const record = entry.raw === null ? null : parseRecord(entry.raw);
        if (
          record
          && normalizeIndexValues(record.indexes?.[input.index]).includes(input.value)
        ) {
          liveRecords.push(record);
        } else {
          stale.push(entry);
        }
      }
      if (stale.length > 0) {
        // Cleanup is optional: the results are already known.
        await pruneDirectoryIndex(client, prefix, queriedIndexKey, stale).catch(() => undefined);
      }
      const start = input.cursor ? Number(input.cursor) : 0;
      const limit = input.limit ?? liveRecords.length;
      const records = liveRecords.slice(start, start + limit);
      const cursor = start + limit < liveRecords.length ? String(start + limit) : undefined;
      return { records, ...(cursor ? { cursor } : {}) };
    },
  };
}

export const createRedisAtomicKVStore = redisAtomicKVStore;
export const createRedisIndexedDirectoryStore = redisIndexedDirectoryStore;

interface StaleDirectoryEntry {
  key: string;
  raw: string | null;
}

async function pruneDirectoryIndex(
  client: RedisCommandClient,
  prefix: string,
  index: string,
  stale: readonly StaleDirectoryEntry[],
): Promise<void> {
  const prune = (entries: readonly StaleDirectoryEntry[]) => command(client, [
    'EVAL', PRUNE_DIRECTORY_INDEX, String(entries.length + 1),
    index, ...entries.map(({ key }) => recordKey(prefix, key)),
    ...entries.flatMap(({ key, raw }) => [key, raw ?? '']),
  ]);
  try {
    await prune(stale);
  } catch (error) {
    if (!isCrossSlot(error)) throw error;
    for (const entry of stale) {
      try {
        await prune([entry]);
      } catch (entryError) {
        if (!isCrossSlot(entryError)) throw entryError;
        // A fenced write needs this record and index in one slot, so none can
        // have recreated the membership.
        await command(client, ['SREM', index, entry.key]);
      }
    }
  }
}

function isCrossSlot(error: unknown): boolean {
  return error instanceof Error && error.message.includes('CROSSSLOT');
}

async function findLegacyDirectoryIndexes(
  client: RedisCommandClient,
  prefix: string,
  recordStorageKey: string,
  key: string,
): Promise<string[]> {
  const marker = 'dir:index:';
  const ownPrefix = `${prefix}${marker}`;
  // Under a nested prefix, a set can equally belong to the enclosing directory.
  if (prefix.includes(marker)) {
    throw new Error(`Redis cannot attribute legacy directory indexes under a prefix containing "${marker}"`);
  }
  const pattern = `${ownPrefix.replace(/[\\*?\[\]]/g, '\\$&')}*`;
  const indexes = new Set<string>();
  let cursor = '0';
  do {
    const page = await command(client, ['EVAL', SCAN_DIRECTORY_INDEXES, '1', recordStorageKey, cursor, pattern]);
    if (!Array.isArray(page) || typeof page[0] !== 'string' || !Array.isArray(page[1])) {
      throw new Error('Invalid Redis directory index scan');
    }
    cursor = page[0];
    // A second marker means the set can belong to a directory with a nested prefix.
    const owned = (page[1] as string[]).filter((index) => !index.slice(ownPrefix.length).includes(marker));
    await Promise.all(owned.map(async (index) => {
      if (await command(client, ['SISMEMBER', index, key]) === 1) indexes.add(index);
    }));
  } while (cursor !== '0');
  return [...indexes];
}

async function writeRecord(
  client: RedisCommandClient,
  prefix: string,
  record: IndexedDirectoryRecord,
): Promise<void> {
  await command(client, ['SET', recordKey(prefix, record.key), JSON.stringify(record)]);
  if (record.ttlSeconds && record.ttlSeconds > 0) {
    await command(client, ['EXPIRE', recordKey(prefix, record.key), String(Math.floor(record.ttlSeconds))]);
  }
  await addIndexEntries(client, prefix, record);
}

async function addIndexEntries(
  client: RedisCommandClient,
  prefix: string,
  record: IndexedDirectoryRecord,
): Promise<void> {
  for (const [name, values] of Object.entries(record.indexes ?? {})) {
    for (const value of normalizeIndexValues(values)) {
      await command(client, ['SADD', indexKey(prefix, name, value), record.key]);
    }
  }
}

async function removeIndexEntries(
  client: RedisCommandClient,
  prefix: string,
  record: IndexedDirectoryRecord,
): Promise<void> {
  for (const [name, values] of Object.entries(record.indexes ?? {})) {
    for (const value of normalizeIndexValues(values)) {
      await command(client, ['SREM', indexKey(prefix, name, value), record.key]);
    }
  }
}

async function command(client: RedisCommandClient, args: string[]): Promise<unknown> {
  return client.sendCommand(args);
}

function parseRecord(value: string): IndexedDirectoryRecord | null {
  const parsed = JSON.parse(value) as IndexedDirectoryRecord;
  return parsed && typeof parsed.key === 'string' && typeof parsed.value === 'string' ? parsed : null;
}

function directoryIndexKeys(prefix: string, record: IndexedDirectoryRecord | null): string[] {
  const keys = Object.entries(record?.indexes ?? {}).flatMap(([name, values]) =>
    normalizeIndexValues(values).map((value) => indexKey(prefix, name, value)));
  return [...new Set(keys)];
}

function normalizeIndexValues(value: string | readonly string[] | null | undefined): string[] {
  if (Array.isArray(value)) return value.filter((entry) => entry.length > 0);
  return typeof value === 'string' && value.length > 0 ? [value] : [];
}

function toKey(prefix: string, key: string): string {
  return `${prefix}${key}`;
}

function recordKey(prefix: string, key: string): string {
  return `${prefix}dir:record:${key}`;
}

function indexKey(prefix: string, index: string, value: string): string {
  return `${prefix}dir:index:${index}:${value}`;
}
