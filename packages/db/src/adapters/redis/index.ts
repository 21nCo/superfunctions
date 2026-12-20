import type {
  AtomicKVStoreAdapter,
  FencedIndexedDirectoryStoreAdapter,
  IndexedDirectoryRecord,
  ProvisionableStoreAdapter,
  StoreProvisioningPlan,
} from '../../adapter/types.js';
import { directoryFence, directoryFenceDecision, type DirectoryFence } from '../../adapter/directory-fence.js';

export interface RedisCommandClient {
  sendCommand(command: string[]): Promise<unknown>;
}

export interface RedisStoreOptions {
  prefix?: string;
}

interface RedisDirectoryFence extends DirectoryFence {
  indexKeys?: string[];
}

// Validate all key types before mutating: Redis scripts do not roll back on a command error.
const MUTATE_DIRECTORY = `
if (redis.call('GET', KEYS[1]) or '') ~= ARGV[1]
    or (redis.call('GET', KEYS[2]) or '') ~= ARGV[2] then return 0 end
for i = 3, #KEYS do
  local kind = redis.call('TYPE', KEYS[i]).ok
  if kind ~= 'set' and kind ~= 'none' then return redis.error_reply('Invalid directory index type') end
end
if ARGV[3] == '' then
  redis.call('DEL', KEYS[1])
elseif ARGV[4] == '' then
  redis.call('SET', KEYS[1], ARGV[3])
else
  redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
end
local lastOldIndex = 2 + tonumber(ARGV[5])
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
      const stored: RedisDirectoryFence = {
        ...next,
        ...(newIndexes.length ? { indexKeys: newIndexes } : {}),
      };
      const recordJson = input.record ? JSON.stringify(input.record) : '';
      const ttl = input.record?.ttlSeconds;
      const expiration = ttl && ttl > 0 ? String(Math.max(1, Math.floor(ttl))) : '';
      for (let attempt = 0; attempt < 8; attempt++) {
        const pair = await command(client, ['MGET', recordStorageKey, fenceStorageKey]);
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Invalid Redis directory snapshot');
        const [rawRecord, rawFence] = pair as [string | null, string | null];
        const current: RedisDirectoryFence | undefined = rawFence === null ? undefined : JSON.parse(rawFence);
        const decision = directoryFenceDecision(current, next);
        if (decision) return decision;
        const oldRecord = rawRecord === null ? null : parseRecord(rawRecord);
        const oldIndexes = new Set([...directoryIndexKeys(prefix, oldRecord), ...(current?.indexKeys ?? [])]);
        const removed = [...oldIndexes].filter((key) => !newIndexes.includes(key));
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
        const keys = [queriedIndexKey, ...stale.map(({ key }) => recordKey(prefix, key))];
        await command(client, [
          'EVAL', PRUNE_DIRECTORY_INDEX, String(keys.length), ...keys,
          ...stale.flatMap(({ key, raw }) => [key, raw ?? '']),
        ]);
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
