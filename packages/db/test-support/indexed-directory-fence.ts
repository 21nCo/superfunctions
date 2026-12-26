import { isDeepStrictEqual } from 'node:util';
import {
  GetCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import type { FencedIndexedDirectoryStoreAdapter } from '../src/adapter/types.js';
import {
  cloudflareDurableObjectIndexedDirectoryStore,
  SuperfunctionsStoresDurableObject,
  type DurableObjectStateLike,
} from '../src/adapters/cloudflare-do/index.js';
import { dynamoDbIndexedDirectoryStore } from '../src/adapters/dynamodb/index.js';
import { createMemoryIndexedDirectoryStore } from '../src/adapters/memory/stores.js';
import { redisIndexedDirectoryStore } from '../src/adapters/redis/index.js';

type Boundary = (send: () => Promise<unknown>) => Promise<unknown>;
const sendDirectly: Boundary = (send) => send();

export interface DirectoryFixture {
  open(boundary?: Boundary): FencedIndexedDirectoryStoreAdapter;
  reopen(): FencedIndexedDirectoryStoreAdapter;
  indexMembers?(index: string, value: string): string[];
}

export interface LegacyDirectoryFixture extends DirectoryFixture {
  indexMembers(index: string, value: string): string[];
  /** Drop the payload but keep its index entries, as provider expiry does. */
  expireRecord(key: string): void;
  /** Number of store-wide searches for legacy index entries. */
  searches(): number;
}

export function memoryDirectoryFixture(): DirectoryFixture {
  const store = createMemoryIndexedDirectoryStore();
  return {
    open: (boundary = sendDirectly) => ({
      ...store,
      async mutateFenced(input) {
        return await boundary(() => store.mutateFenced(input)) as Awaited<ReturnType<typeof store.mutateFenced>>;
      },
    }),
    reopen: () => store,
  };
}

export function redisDirectoryFixture() {
  const values = new Map<string, string>();
  const hashes = new Map<string, { record?: string; fence: string }>();
  const sets = new Map<string, Set<string>>();
  let searches = 0;
  const members = (index: string) => {
    const set = sets.get(index) ?? new Set<string>();
    sets.set(index, set);
    return set;
  };
  function execute([op, ...args]: string[]): unknown {
    const key = args[0]!;
    switch (op) {
      case 'GET':
      case 'GETDEL': {
        if (hashes.has(key)) throw new Error('WRONGTYPE Redis hash');
        const value = values.get(key) ?? null;
        if (op === 'GETDEL') values.delete(key);
        return value;
      }
      case 'HMGET': {
        const hash = hashes.get(key);
        return [hash?.record ?? null, hash?.fence ?? null];
      }
      case 'SET': {
        const previous = values.get(key) ?? null;
        if (args.includes('NX') && (previous !== null || hashes.has(key))) return null;
        if (args.includes('GET') && hashes.has(key)) throw new Error('WRONGTYPE Redis hash');
        hashes.delete(key);
        values.set(key, args[1]!);
        return args.includes('GET') ? previous : 'OK';
      }
      case 'DEL': return Number(values.delete(key) || hashes.delete(key));
      case 'EXPIRE': return Number(values.has(key) || hashes.has(key));
      case 'SMEMBERS': return [...members(key)];
      case 'SISMEMBER': return Number(members(key).has(args[1]!));
      case 'SADD': members(key).add(args[1]!); return 1;
      case 'SREM': return args.slice(1).filter((item) => members(key).delete(item)).length;
      case 'EVAL': {
        if (key.includes("redis.call('SCAN'")) {
          searches += 1;
          const start = args[4]!.slice(0, -1).replace(/\\(.)/g, '$1');
          return ['0', [...sets.keys()].filter((index) => index.startsWith(start))];
        }
        const argStart = 2 + Number(args[1]);
        const [primary, ...indexes] = args.slice(2, argStart);
        const scriptArgs = args.slice(argStart);
        if (key.includes('local lastOldIndex')) {
          const [oldRecord, oldFence, newRecord, , removed, recordKey, newFence] = scriptArgs;
          const hash = hashes.get(primary!);
          if ((hash?.record ?? values.get(primary!) ?? '') !== oldRecord || (hash?.fence ?? '') !== oldFence) return 0;
          values.delete(primary!);
          hashes.set(primary!, { record: newRecord || undefined, fence: newFence! });
          for (const index of indexes.slice(0, Number(removed))) members(index).delete(recordKey!);
          for (const index of indexes.slice(Number(removed))) members(index).add(recordKey!);
        } else {
          for (const [i, recordKey] of args.slice(3, argStart).entries()) {
            if ((hashes.get(recordKey)?.record ?? values.get(recordKey) ?? '') === scriptArgs[2 * i + 1]) {
              members(primary!).delete(scriptArgs[2 * i]!);
            }
          }
        }
        return 1;
      }
      default: throw new Error(`Unexpected Redis command: ${op}`);
    }
  }
  const open = (
    boundary = sendDirectly,
    prune = sendDirectly,
    prefix = '',
    authorize: (args: string[], send: () => unknown) => unknown = (_args, send) => send(),
  ) => redisIndexedDirectoryStore({
    async sendCommand(args) {
      return authorize(args, () => {
        if (args[0] !== 'EVAL' || args[1]?.includes("redis.call('SCAN'")) return execute(args);
        const intercept = args[1]?.includes('local lastOldIndex') ? boundary : prune;
        return intercept(async () => execute(args));
      });
    },
  }, { prefix });
  return {
    open,
    reopen: open,
    indexMembers: (index: string, value: string) => [...members(`dir:index:${index}:${value}`)],
    expireRecord(key: string) {
      const storageKey = `dir:record:${key}`;
      const hash = hashes.get(storageKey);
      if (hash) delete hash.record;
      else values.delete(storageKey);
    },
    searches: () => searches,
  } satisfies LegacyDirectoryFixture;
}

type TransactionPut = NonNullable<NonNullable<TransactWriteCommand['input']['TransactItems']>[number]['Put']>;

/** Evaluates conditions that join equality and attribute_not_exists with AND, and accepts the ordinary claim. */
function conditionHolds(put: TransactionPut | undefined, current: Record<string, unknown> | undefined): boolean {
  const { ConditionExpression: condition, ExpressionAttributeNames: names, ExpressionAttributeValues: values } = put ?? {};
  if (!condition || condition.startsWith('(')) return true;
  const read = (name: string) => current?.[names?.[name] ?? name];
  return condition.split(' AND ').every((test) => {
    const absent = /^attribute_not_exists\((.+)\)$/.exec(test);
    if (absent) return read(absent[1]!) === undefined;
    const equal = /^(\S+) = (:\S+)$/.exec(test);
    if (!equal) throw new Error(`Unexpected DynamoDB condition: ${test}`);
    return current !== undefined && isDeepStrictEqual(read(equal[1]!), values?.[equal[2]!]);
  });
}

export function dynamoDirectoryFixture() {
  const items = new Map<string, Record<string, unknown>>();
  let searches = 0;
  const itemId = (item: Record<string, unknown>) => JSON.stringify([item.PK, item.SK]);
  const open = (boundary = sendDirectly) => dynamoDbIndexedDirectoryStore({
    tableName: 'test-directory',
    documentClient: {
      async send(command: GetCommand | QueryCommand | ScanCommand | TransactWriteCommand) {
        if (command instanceof GetCommand) {
          return { Item: items.get(itemId(command.input.Key!)) };
        }
        if (command instanceof QueryCommand) {
          return { Items: [...items.values()].filter((item) => item.PK === command.input.ExpressionAttributeValues?.[':pk']) };
        }
        if (command instanceof ScanCommand) {
          searches += 1;
          const key = command.input.ExpressionAttributeValues?.[':key'];
          return { Items: [...items.values()].filter((item) => item.itemType === 'directoryIndex' && item.SK === key) };
        }
        const transaction = command.input.TransactItems!;
        const commit = async () => {
          const visited = new Set<string>();
          const reasons = transaction.map(({ Put, Delete }) => {
            const id = itemId(Put?.Item ?? Delete!.Key!);
            if (visited.has(id)) throw new Error('Duplicate item in transaction');
            visited.add(id);
            return { Code: conditionHolds(Put, items.get(id)) ? 'None' : 'ConditionalCheckFailed' };
          });
          if (reasons.some(({ Code }) => Code !== 'None')) {
            throw Object.assign(new Error('Directory CAS missed'), {
              name: 'TransactionCanceledException',
              CancellationReasons: reasons,
            });
          }
          for (const { Put, Delete } of transaction) {
            if (Put) {
              const item = structuredClone(Put.Item!);
              const indexes = item.indexes as Record<string, unknown> | undefined;
              // The document client's map marshaller drops this property.
              if (indexes) delete indexes.__proto__;
              items.set(itemId(item), item);
            }
            if (Delete) items.delete(itemId(Delete.Key!));
          }
          return {};
        };
        return transaction.some(({ Put }) => Put?.Item?.SK === 'FENCE') ? boundary(commit) : commit();
      },
    } as DynamoDBDocumentClient,
  });
  return {
    open,
    reopen: open,
    expireRecord: (key: string) => { items.delete(itemId({ PK: `DIR#${key}`, SK: 'RECORD' })); },
    indexMembers: (index, value) => [...items.values()]
      .filter((item) => item.PK === `IDX#${index}#${value}`)
      .map((item) => String(item.dirKey)),
    edgeExpiry: (index: string, value: string, key: string) =>
      items.get(itemId({ PK: `IDX#${index}#${value}`, SK: `R#${key}` }))?.expiresAt,
    searches: () => searches,
  } satisfies LegacyDirectoryFixture;
}

export function durableObjectDirectoryFixture() {
  type Storage = Pick<DurableObjectStateLike['storage'], 'get' | 'put' | 'delete' | 'list'>;
  const values = new Map<string, unknown>();
  let rejectKey: string | undefined;
  let searches = 0;
  const storageFor = (entries: Map<string, unknown>): Storage => ({
    get: async <T>(key: string) => structuredClone(entries.get(key)) as T | undefined,
    put: async (key, value) => {
      if (key === rejectKey) {
        rejectKey = undefined;
        throw new Error('test storage write rejected');
      }
      entries.set(key, structuredClone(value));
    },
    delete: async (key) => entries.delete(key),
    list: async <T>({ prefix, limit, startAfter = '' }: { prefix: string; limit: number; startAfter?: string }) => {
      if (!startAfter) searches += 1;
      return new Map([...entries]
        .filter(([key]) => key.startsWith(prefix) && key > startAfter)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .slice(0, limit)
        .map(([key, value]) => [key, structuredClone(value) as T]));
    },
  });
  let queue = Promise.resolve();
  const load = () => new SuperfunctionsStoresDurableObject({
    storage: {
      ...storageFor(values),
      transaction<T>(operation: (txn: Storage) => Promise<T>) {
        const result = queue.then(async () => {
          const draft = new Map(values);
          const output = await operation(storageFor(draft));
          values.clear();
          for (const [key, value] of draft) values.set(key, value);
          return output;
        });
        queue = result.then(() => undefined, () => undefined);
        return result;
      },
    },
  });
  let object = load();
  const open = (boundary = sendDirectly) => cloudflareDurableObjectIndexedDirectoryStore({
    idFromName: (name) => name,
    get: () => ({
      async fetch(input, init) {
        const send = () => object.fetch(new Request(input, init));
        return typeof init?.body === 'string' && JSON.parse(init.body).operation === 'directory.mutateFenced'
          ? await boundary(send) as Response
          : send();
      },
    }),
  });
  return {
    open,
    reopen() {
      object = load();
      return open();
    },
    indexMembers: (index, value) => values.get(`directory:index:${index}:${value}`) as string[] ?? [],
    rejectFenceWrite: (key) => { rejectKey = `directory:fence:${key}`; },
    expireRecord: (key) => { values.delete(`directory:record:${key}`); },
    searches: () => searches,
  } satisfies LegacyDirectoryFixture & { rejectFenceWrite(key: string): void };
}
