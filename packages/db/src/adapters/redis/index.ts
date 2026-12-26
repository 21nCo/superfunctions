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
local kind = redis.call('TYPE', KEYS[1]).ok
local record, fence = false, false
if kind == 'hash' then
  local fields = redis.call('HMGET', KEYS[1], 'record', 'fence')
  record, fence = fields[1], fields[2]
  if not fence then return redis.error_reply('Invalid Redis directory hash') end
elseif kind == 'string' then
  record = redis.call('GET', KEYS[1])
elseif kind ~= 'none' then
  return redis.error_reply('Invalid directory record type')
end
if (record or '') ~= ARGV[1] or (fence or '') ~= ARGV[2] then return 0 end
local recordWrite = {'HDEL', KEYS[1], 'record'}
local expiry
if ARGV[3] ~= '' then
  recordWrite = {'HSET', KEYS[1], 'record', ARGV[3]}
  if ARGV[4] ~= '' then expiry = {'HEXPIRE', KEYS[1], ARGV[4], 'FIELDS', 1, 'record'} end
end
if not redis.acl_check_cmd(unpack(recordWrite))
    or not redis.acl_check_cmd('HSET', KEYS[1], 'fence', ARGV[7])
    or (kind == 'string' and not redis.acl_check_cmd('DEL', KEYS[1]))
    or (expiry and not redis.acl_check_cmd(unpack(expiry))) then
  return redis.error_reply('NOPERM directory record or fence write')
end
local lastOldIndex = 1 + tonumber(ARGV[5])
for i = 2, #KEYS do
  local kind = redis.call('TYPE', KEYS[i]).ok
  if kind ~= 'set' and kind ~= 'none' then return redis.error_reply('Invalid directory index type') end
  local command = i <= lastOldIndex and 'SREM' or 'SADD'
  if not redis.acl_check_cmd(command, KEYS[i], ARGV[6]) then
    return redis.error_reply('NOPERM directory index write')
  end
end
if kind == 'string' then redis.call('DEL', KEYS[1]) end
redis.call('HSET', KEYS[1], 'fence', ARGV[7])
redis.call(unpack(recordWrite))
if expiry then redis.call(unpack(expiry)) end
for i = 2, lastOldIndex do redis.call('SREM', KEYS[i], ARGV[6]) end
for i = lastOldIndex + 1, #KEYS do redis.call('SADD', KEYS[i], ARGV[6]) end
return 1
`;

const PRUNE_DIRECTORY_INDEX = `
local function pruneString(i, j)
  if (redis.call('GET', KEYS[i]) or '') == ARGV[j + 1] then
    redis.call('SREM', KEYS[1], ARGV[j])
  end
end
for i = 2, #KEYS do
  local j = 2 * i - 3
  local ok, err = pcall(pruneString, i, j)
  if not ok then
    if not string.find(err, 'WRONGTYPE', 1, true) then return redis.error_reply(err) end
    if (redis.call('HGET', KEYS[i], 'record') or '') == ARGV[j + 1] then
      redis.call('SREM', KEYS[1], ARGV[j])
    end
  end
end
return 1
`;

// A keyed script routes every scan page to the shard that holds the directory's hash slot.
const INDEX_MARKER = 'dir:index:';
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
  const read = (key: string) => readDirectoryEntry(client, recordKey(prefix, key));

  async function indexLegacyRecord(storageKey: string, record: IndexedDirectoryRecord) {
    if (record.ttlSeconds && record.ttlSeconds > 0) {
      await command(client, ['EXPIRE', storageKey, String(Math.floor(record.ttlSeconds))]);
    }
    await addIndexEntries(client, prefix, record);
  }

  async function mutateUnfenced(key: string, record: IndexedDirectoryRecord | null) {
    const storageKey = recordKey(prefix, key);
    for (let attempt = 0; attempt < 8; attempt++) {
      const entry = await read(key);
      if (entry.fence) {
        if (await writeFencedEntry(client, prefix, key, entry, entry.fence, record)) return;
        continue;
      }
      // Keep legacy cleanup before the record write, so a later writer
      // cannot commit and then lose its membership to this cleanup.
      if (entry.record) await removeIndexEntries(client, prefix, entry.record);
      if (record === null) {
        await command(client, ['DEL', storageKey]);
      } else {
        await command(client, ['SET', storageKey, JSON.stringify(record)]);
        await indexLegacyRecord(storageKey, record);
      }
      return;
    }
    throw new Error('Redis unfenced directory mutation did not settle after concurrent writes');
  }

  return {
    getProvisioningPlan() {
      return redisStoreProvisioningPlan(options);
    },
    async get(key) {
      return (await read(key)).record;
    },
    async put(record) {
      await mutateUnfenced(record.key, record);
    },
    async putIfAbsent(record) {
      const storageKey = recordKey(prefix, record.key);
      const claim = ['SET', storageKey, JSON.stringify(record), 'NX'];
      for (let attempt = 0; attempt < 8; attempt++) {
        // A fresh claim also works for clients that have no read permission.
        if (await command(client, claim) === 'OK') {
          await indexLegacyRecord(storageKey, record);
          return { inserted: true };
        }
        const entry = await read(record.key);
        if (entry.record) return { inserted: false, existing: entry.record };
        if (!entry.fence) return { inserted: false };
        if (await writeFencedEntry(client, prefix, record.key, entry, entry.fence, record)) {
          return { inserted: true };
        }
      }
      throw new Error('Redis directory claim did not settle after concurrent writes');
    },
    async update(record) {
      await this.put(record);
      return record;
    },
    async delete(key) {
      await mutateUnfenced(key, null);
    },
    async mutateFenced(input) {
      const next = directoryFence(input);
      const recordStorageKey = recordKey(prefix, input.key);
      for (let attempt = 0; attempt < 8; attempt++) {
        const entry = await read(input.key);
        const decision = directoryFenceDecision(entry.fence, next);
        if (decision) return decision;
        const { discover, deferred } = legacyIndexPlan(entry.fence, input, entry.record !== null);
        const discovered = discover
          ? await findLegacyDirectoryIndexes(client, prefix, recordStorageKey, input.key, entry.record)
          : [];
        if (await writeFencedEntry(client, prefix, input.key, entry, { ...next, ...deferred }, input.record, discovered)) {
          return 'applied';
        }
      }
      throw new Error('Redis fenced directory mutation did not settle after concurrent writes');
    },
    async query(input) {
      const queriedIndexKey = indexKey(prefix, input.index, input.value);
      const keys = await command(client, ['SMEMBERS', queriedIndexKey]);
      const allKeys = Array.isArray(keys) ? keys.map(String) : [];
      const entries = await Promise.all(allKeys.map(async (key) => ({ key, ...await read(key) })));
      const stale: typeof entries = [];
      const liveRecords: IndexedDirectoryRecord[] = [];
      for (const entry of entries) {
        const { record } = entry;
        if (
          record
          && normalizeIndexValues(record.indexes?.[input.index]).includes(input.value)
        ) {
          liveRecords.push(record);
        } else if (!directoryIndexKeys(prefix, record).includes(queriedIndexKey)) {
          stale.push(entry);
        }
      }
      if (stale.length > 0 && !hasOtherIndexPrefix(queriedIndexKey, prefix.length)) {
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

function isWrongType(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('WRONGTYPE');
}

async function readDirectoryEntry(client: RedisCommandClient, key: string) {
  let raw: string | null;
  let rawFence: string | null = null;
  try {
    const value = await command(client, ['GET', key]);
    raw = typeof value === 'string' ? value : null;
  } catch (error) {
    if (!isWrongType(error)) throw error;
    const fields = await command(client, ['HMGET', key, 'record', 'fence']);
    if (!Array.isArray(fields) || fields.length !== 2 || typeof fields[1] !== 'string') {
      throw new Error('Invalid Redis directory hash');
    }
    [raw, rawFence] = fields as [string | null, string];
  }
  return {
    raw,
    rawFence,
    record: raw === null ? null : parseRecord(raw),
    fence: rawFence === null ? undefined : JSON.parse(rawFence) as RedisDirectoryFence,
  };
}

async function writeFencedEntry(
  client: RedisCommandClient,
  prefix: string,
  key: string,
  entry: Awaited<ReturnType<typeof readDirectoryEntry>>,
  fence: DirectoryFence,
  record: IndexedDirectoryRecord | null,
  discovered: readonly string[] = [],
): Promise<boolean> {
  const ttl = record?.ttlSeconds;
  // Bound HEXPIRE's millisecond deadline before the script makes any writes.
  if (ttl !== undefined && ttl > 0 && Math.ceil(ttl) > 2 ** 31 - 1) {
    throw new Error('Invalid Redis directory TTL');
  }
  const expiration = ttl && ttl > 0 ? String(Math.max(1, Math.floor(ttl))) : '';
  const newIndexes = directoryIndexKeys(prefix, record);
  const oldIndexes = new Set([
    ...(entry.fence?.indexKeys ?? directoryIndexKeys(prefix, entry.record)),
    ...discovered,
  ]);
  const removed = [...oldIndexes].filter((index) => !newIndexes.includes(index));
  // The legacy set's relative member cannot distinguish different prefixes.
  // Refuse all ambiguous writes, even when the key skips legacy discovery.
  if ([...removed, ...newIndexes].some((index) => hasOtherIndexPrefix(index, prefix.length))) {
    throw new Error('Redis cannot mutate ambiguous directory indexes with overlapping prefixes');
  }
  const stored: RedisDirectoryFence = { ...fence, indexKeys: newIndexes };
  const keys = [recordKey(prefix, key), ...removed, ...newIndexes];
  const result = await command(client, [
    'EVAL', MUTATE_DIRECTORY, String(keys.length), ...keys,
    entry.raw ?? '', entry.rawFence ?? '', record ? JSON.stringify(record) : '', expiration,
    String(removed.length), key, JSON.stringify(stored),
  ]);
  if (result !== 0 && result !== 1) throw new Error('Invalid Redis directory mutation result');
  return result === 1;
}

async function findLegacyDirectoryIndexes(
  client: RedisCommandClient,
  prefix: string,
  recordStorageKey: string,
  key: string,
  record: IndexedDirectoryRecord | null,
): Promise<string[]> {
  const ownPrefix = `${prefix}${INDEX_MARKER}`;
  // Under a nested prefix, a set can equally belong to the enclosing directory.
  if (prefix.includes(INDEX_MARKER)) {
    throw new Error(`Redis cannot attribute legacy directory indexes under a prefix containing "${INDEX_MARKER}"`);
  }
  const pattern = `${ownPrefix.replace(/[\\*?\[\]]/g, '\\$&')}*`;
  const indexes = new Set<string>();
  const currentIndexes = directoryIndexKeys(prefix, record);
  let cursor = '0';
  do {
    const page = await command(client, ['EVAL', SCAN_DIRECTORY_INDEXES, '1', recordStorageKey, cursor, pattern]);
    if (!Array.isArray(page) || typeof page[0] !== 'string' || !Array.isArray(page[1])) {
      throw new Error('Invalid Redis directory index scan');
    }
    cursor = page[0];
    await Promise.all((page[1] as string[]).map(async (index) => {
      if (await command(client, ['SISMEMBER', index, key]) !== 1) return;
      const nested = await nestedIndexOwner(client, index, ownPrefix.length, key);
      if (!nested.possible) {
        indexes.add(index);
      } else if (!record || !nested.confirmed || currentIndexes.includes(index)) {
        throw new Error('Redis cannot attribute legacy directory indexes with overlapping prefixes');
      }
    }));
  } while (cursor !== '0');
  return [...indexes];
}

function* indexPrefixOffsets(index: string, offset = 0) {
  for (let split = index.indexOf(INDEX_MARKER, offset); split !== -1; split = index.indexOf(INDEX_MARKER, split + INDEX_MARKER.length)) {
    const separator = index.indexOf(':', split + INDEX_MARKER.length);
    if (separator !== -1 && separator < index.length - 1) yield split;
  }
}

function hasOtherIndexPrefix(index: string, ownOffset: number): boolean {
  for (const offset of indexPrefixOffsets(index)) {
    if (offset !== ownOffset) return true;
  }
  return false;
}

async function nestedIndexOwner(
  client: RedisCommandClient, index: string, offset: number, key: string,
): Promise<{ possible: boolean; confirmed: boolean }> {
  let possible = false;
  for (const split of indexPrefixOffsets(index, offset)) {
    possible = true;
    const nestedPrefix = index.slice(0, split);
    const entry = await readDirectoryEntry(client, recordKey(nestedPrefix, key));
    if (directoryIndexKeys(nestedPrefix, entry.record).includes(index)) return { possible, confirmed: true };
  }
  return { possible, confirmed: false };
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
  return `${prefix}${INDEX_MARKER}${index}:${value}`;
}
