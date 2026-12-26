import { DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  AtomicKVStoreAdapter,
  FencedIndexedDirectoryStoreAdapter,
  IndexedDirectoryRecord,
  ProvisionableStoreAdapter,
  StoreProvisioningPlan,
} from '../../adapter/types.js';
import { directoryFenceDecision, legacyIndexPlan, snapshotMutation, type DirectoryFence } from '../../adapter/directory-fence.js';

const KV_SORT_KEY = 'KV';
const DIRECTORY_RECORD_SORT_KEY = 'RECORD';
const DIRECTORY_FENCE_SORT_KEY = 'FENCE';

export interface DynamoDbStoreOptions extends DynamoDBClientConfig {
  tableName: string;
  documentClient?: DynamoDBDocumentClient;
  documentClientConfig?: Parameters<typeof DynamoDBDocumentClient.from>[1];
  consistentRead?: boolean;
}

export interface DynamoDbSingleTableDefinition {
  tableName: string;
  partitionKey: 'PK';
  sortKey: 'SK';
  ttlAttribute: 'expiresAt';
  globalSecondaryIndexes: [];
}

export function dynamoDbSingleTableDefinition(tableName: string): DynamoDbSingleTableDefinition {
  return {
    tableName,
    partitionKey: 'PK',
    sortKey: 'SK',
    ttlAttribute: 'expiresAt',
    globalSecondaryIndexes: [],
  };
}

export function dynamoDbStoreProvisioningPlan(tableName: string): StoreProvisioningPlan {
  return {
    id: `dynamodb:${tableName}`,
    provider: 'dynamodb',
    resources: [
      {
        type: 'dynamodb-table',
        name: tableName,
        tableName,
        billingMode: 'PAY_PER_REQUEST',
        attributeDefinitions: [
          { AttributeName: 'PK', AttributeType: 'S' },
          { AttributeName: 'SK', AttributeType: 'S' },
        ],
        keySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'SK', KeyType: 'RANGE' },
        ],
        ttl: {
          attributeName: 'expiresAt',
          enabled: true,
        },
        globalSecondaryIndexes: [],
      },
    ],
    notes: [
      'This single table backs AtomicKVStoreAdapter and IndexedDirectoryStoreAdapter records.',
      'Directory secondary indexes are stored as index edge items under PK = IDX#<index>#<value>; no DynamoDB GSI is required.',
    ],
  };
}

export function dynamoDbAtomicKVStore(
  options: DynamoDbStoreOptions,
): AtomicKVStoreAdapter & ProvisionableStoreAdapter {
  const client = documentClient(options);

  return {
    getProvisioningPlan() {
      return dynamoDbStoreProvisioningPlan(options.tableName);
    },
    async get(key) {
      const result = await client.send(new GetCommand({
        TableName: options.tableName,
        Key: { PK: kvPk(key), SK: KV_SORT_KEY },
        ConsistentRead: options.consistentRead,
      }));
      const item = result.Item;
      if (!item || isExpired(item.expiresAt)) return null;
      if (typeof item.value === 'string') return item.value;
      if (typeof item.counter === 'number') return String(item.counter);
      return null;
    },
    async set(input) {
      await client.send(new PutCommand({
        TableName: options.tableName,
        Item: kvItem(input.key, input.value, input.ttlSeconds),
      }));
    },
    async setIfAbsent(input) {
      const currentEpochSeconds = Math.floor(Date.now() / 1000);
      try {
        await client.send(new PutCommand({
          TableName: options.tableName,
          Item: kvItem(input.key, input.value, input.ttlSeconds),
          ConditionExpression: '(attribute_not_exists(#pk) OR #expiresAt <= :now)',
          ExpressionAttributeNames: {
            '#pk': 'PK',
            '#expiresAt': 'expiresAt',
          },
          ExpressionAttributeValues: {
            ':now': currentEpochSeconds,
          },
        }));
        return { inserted: true };
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
        const existing = await this.get(input.key);
        return { inserted: false, ...(existing === null ? {} : { existing }) };
      }
    },
    async compareAndSet(input) {
      const currentEpochSeconds = Math.floor(Date.now() / 1000);
      const expectingMissing = input.expected === null;
      const expectedLegacyCounter = input.expected === null
        ? undefined
        : parseCanonicalNumber(input.expected);
      try {
        await client.send(new PutCommand({
          TableName: options.tableName,
          Item: kvItem(input.key, input.value, input.ttlSeconds),
          ConditionExpression: expectingMissing
            ? '(attribute_not_exists(#pk) OR #expiresAt <= :now)'
            : `${expectedLegacyCounter === undefined
              ? '#value = :expected'
              : '(#value = :expected OR (attribute_not_exists(#value) AND #counter = :expectedCounter))'} AND (attribute_not_exists(#expiresAt) OR #expiresAt > :now)`,
          ExpressionAttributeNames: {
            '#pk': 'PK',
            '#expiresAt': 'expiresAt',
            ...(expectingMissing ? {} : {
              '#value': 'value',
              ...(expectedLegacyCounter === undefined ? {} : { '#counter': 'counter' }),
            }),
          },
          ExpressionAttributeValues: {
            ':now': currentEpochSeconds,
            ...(expectingMissing ? {} : {
              ':expected': input.expected,
              ...(expectedLegacyCounter === undefined
                ? {}
                : { ':expectedCounter': expectedLegacyCounter }),
            }),
          },
        }));
        return { updated: true };
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
        const existing = await this.get(input.key);
        return { updated: false, ...(existing === null ? {} : { existing }) };
      }
    },
    async delete(key) {
      await client.send(new DeleteCommand({
        TableName: options.tableName,
        Key: { PK: kvPk(key), SK: KV_SORT_KEY },
      }));
    },
    async incr(input) {
      for (;;) {
        const current = await this.get(input.key);
        const value = Number(current ?? '0') + (input.by ?? 1);
        const result = await this.compareAndSet!({
          key: input.key,
          expected: current,
          value: String(value),
          ttlSeconds: input.ttlSeconds,
        });
        if (result.updated) {
          return { value };
        }
      }
    },
    async isHealthy() {
      await client.send(new QueryCommand({
        TableName: options.tableName,
        KeyConditionExpression: '#pk = :pk',
        ExpressionAttributeNames: { '#pk': 'PK' },
        ExpressionAttributeValues: { ':pk': '__healthcheck__' },
        Limit: 1,
      }));
      return true;
    },
  };
}

export function dynamoDbIndexedDirectoryStore(
  options: DynamoDbStoreOptions,
): FencedIndexedDirectoryStoreAdapter & ProvisionableStoreAdapter {
  const client = documentClient(options);
  const tableName = options.tableName;
  const readItem = async (key: string, sortKey = DIRECTORY_RECORD_SORT_KEY) => {
    const result = await client.send(new GetCommand({
      TableName: tableName,
      Key: { PK: directoryRecordPk(key), SK: sortKey },
      // Directory reads gate authorization, index cleanup, and fenced writes.
      ConsistentRead: true,
    }));
    return result.Item;
  };

  return {
    getProvisioningPlan() {
      return dynamoDbStoreProvisioningPlan(options.tableName);
    },
    async get(key) {
      return fromDirectoryItem(await readItem(key));
    },
    async put(record) {
      const existing = await this.get(record.key);
      await writeDirectoryRecord(client, options.tableName, record, existing);
    },
    async putIfAbsent(record) {
      try {
        await writeDirectoryRecord(client, options.tableName, record, null, {
          expression: '(attribute_not_exists(#pk) OR #expiresAt <= :now)',
          names: {
            '#pk': 'PK',
            '#expiresAt': 'expiresAt',
          },
          values: {
            ':now': Math.floor(Date.now() / 1000),
          },
        });
        return { inserted: true };
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
        const existing = await this.get(record.key);
        return { inserted: false, ...(existing ? { existing } : {}) };
      }
    },
    async update(record) {
      await this.put(record);
      return record;
    },
    async delete(key) {
      const existing = await this.get(key);
      await client.send(new TransactWriteCommand({
        TransactItems: [
          ...directoryEdgeChanges(tableName, key, indexEdges(existing?.indexes).map(({ pk }) => pk), []),
          { Delete: { TableName: tableName, Key: { PK: directoryRecordPk(key), SK: DIRECTORY_RECORD_SORT_KEY } } },
        ],
      }));
    },
    async mutateFenced(request) {
      const { mutation: input, fence: next } = snapshotMutation(request);
      const pk = directoryRecordPk(input.key);
      let discovered: string[] | undefined;
      for (let attempt = 0; attempt < 8; attempt++) {
        const fence = await readItem(input.key, DIRECTORY_FENCE_SORT_KEY);
        const previousStamp = fence?.stamp as string | undefined;
        const current: DirectoryFence | undefined = previousStamp === undefined
          ? undefined : JSON.parse(previousStamp);
        const decision = directoryFenceDecision(current, next);
        if (decision) return decision;

        // An expired payload still names its edges until DynamoDB removes the item.
        const storedItem = await readItem(input.key);
        const { discover, deferred } = legacyIndexPlan(current, input, storedItem !== undefined);
        // Only fenced writers can race this, and they track their own edges in
        // the fence, so the result stays valid when the transaction has to retry.
        if (discover) discovered ??= await findLegacyDirectoryIndexes(client, tableName, input.key);
        const oldIndexKeys = [
          ...(fence?.indexKeys as string[] | undefined) ?? [],
          ...itemIndexKeys(storedItem),
          ...(discover ? discovered ?? [] : []),
        ];
        const expiresAt = ttlEpochSeconds(input.record?.ttlSeconds);
        const recordItem = input.record ? toDirectoryItem({
          ...input.record,
          indexes: normalizeIndexes(input.record.indexes ?? {}),
        }, expiresAt) : undefined;
        const newEdges = indexEdges(directoryItemIndexes(recordItem));
        // Every write commits a record with all its edges, so the stored record
        // proves which edges exist. An edge that expires, now or before, is
        // written again: its own expiry has to follow the record's.
        const unchanged = new Set(
          expiresAt === undefined && storedItem?.expiresAt === undefined ? itemIndexKeys(storedItem) : [],
        );
        const edgeChanges = directoryEdgeChanges(tableName, input.key, oldIndexKeys, newEdges, expiresAt, unchanged);
        if (edgeChanges.length > 98) {
          throw new Error('DynamoDB fenced directory mutation supports at most 98 distinct changed index edges');
        }
        try {
          await client.send(new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: tableName,
                  Item: {
                    PK: pk,
                    SK: DIRECTORY_FENCE_SORT_KEY,
                    stamp: JSON.stringify({ ...next, ...deferred }),
                    ...(newEdges.length ? { indexKeys: newEdges.map(({ pk }) => pk) } : {}),
                  },
                  ...(previousStamp === undefined
                    ? { ConditionExpression: 'attribute_not_exists(PK)' }
                    : {
                        ConditionExpression: '#stamp = :stamp',
                        ExpressionAttributeNames: { '#stamp': 'stamp' },
                        ExpressionAttributeValues: { ':stamp': previousStamp },
                      }),
                },
              },
              recordItem
                ? { Put: {
                    TableName: tableName,
                    Item: recordItem,
                    ...(newEdges.some(({ pk }) => unchanged.has(pk)) ? sameEdgesCondition(storedItem!) : {}),
                  } }
                : { Delete: { TableName: tableName, Key: { PK: pk, SK: DIRECTORY_RECORD_SORT_KEY } } },
              ...edgeChanges,
            ],
          }));
          return 'applied';
        } catch (error) {
          if (!isConditionalCheckFailed(error) && !hasCancellationReason(error, 'TransactionConflict')) throw error;
        }
      }
      throw new Error('DynamoDB fenced directory mutation did not settle after concurrent writes');
    },
    async query(input) {
      const records: IndexedDirectoryRecord[] = [];
      let exclusiveStartKey = input.cursor
        ? JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'))
        : undefined;
      let lastEvaluatedKey: Record<string, unknown> | undefined;
      do {
        const remaining = input.limit === undefined
          ? undefined
          : input.limit - records.length;
        if (remaining !== undefined && remaining <= 0) break;
        const result = await client.send(new QueryCommand({
          TableName: options.tableName,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': 'PK' },
          ExpressionAttributeValues: { ':pk': directoryIndexPk(input.index, input.value) },
          Limit: remaining,
          ExclusiveStartKey: exclusiveStartKey,
        }));
        const keys = (result.Items ?? [])
          .map((item) => typeof item.dirKey === 'string' ? item.dirKey : null)
          .filter((key): key is string => Boolean(key));
        const pageRecords = (
          await Promise.all(keys.map((key) => this.get(key)))
        ).filter((record): record is IndexedDirectoryRecord =>
          Boolean(
            record
            && normalizeIndexValues(record.indexes?.[input.index]).includes(input.value),
          )
        );
        records.push(...pageRecords);
        lastEvaluatedKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
        exclusiveStartKey = lastEvaluatedKey;
        if (input.limit === undefined) break;
      } while (lastEvaluatedKey && records.length < input.limit);
      return {
        records,
        ...(lastEvaluatedKey
          ? { cursor: Buffer.from(JSON.stringify(lastEvaluatedKey)).toString('base64url') }
          : {}),
      };
    },
  };
}

export const createDynamoDbAtomicKVStore = dynamoDbAtomicKVStore;
export const createDynamoDbIndexedDirectoryStore = dynamoDbIndexedDirectoryStore;

async function writeDirectoryRecord(
  client: DynamoDBDocumentClient,
  tableName: string,
  record: IndexedDirectoryRecord,
  existing: IndexedDirectoryRecord | null,
  condition?: {
    expression: string;
    names?: Record<string, string>;
    values?: Record<string, unknown>;
  },
): Promise<void> {
  const oldIndexKeys = indexEdges(existing?.indexes).map(({ pk }) => pk);
  const expiresAt = ttlEpochSeconds(record.ttlSeconds);
  const item = toDirectoryItem(record, expiresAt);
  const edges = directoryEdgeChanges(tableName, record.key, oldIndexKeys, indexEdges(directoryItemIndexes(item)), expiresAt);
  await client.send(new TransactWriteCommand({
    TransactItems: [
      {
        Put: {
          TableName: tableName,
          Item: item,
          ...(condition
            ? {
                ConditionExpression: condition.expression,
                ...(condition.names ? { ExpressionAttributeNames: condition.names } : {}),
                ...(condition.values ? { ExpressionAttributeValues: condition.values } : {}),
              }
            : {}),
        },
      },
      ...edges,
    ],
  }));
}

async function findLegacyDirectoryIndexes(
  client: DynamoDBDocumentClient,
  tableName: string,
  key: string,
): Promise<string[]> {
  const indexes: string[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new ScanCommand({
      TableName: tableName,
      ConsistentRead: true,
      FilterExpression: '#kind = :kind AND #sk = :key AND begins_with(#pk, :prefix)',
      ProjectionExpression: '#pk',
      ExpressionAttributeNames: { '#kind': 'itemType', '#pk': 'PK', '#sk': 'SK' },
      ExpressionAttributeValues: { ':kind': 'directoryIndex', ':key': `R#${key}`, ':prefix': 'IDX#' },
      ExclusiveStartKey: exclusiveStartKey,
    }));
    for (const item of page.Items ?? []) indexes.push(item.PK as string);
    exclusiveStartKey = page.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return indexes;
}

function directoryEdgeChanges(
  tableName: string,
  key: string,
  oldIndexKeys: readonly string[],
  newEdges: readonly DirectoryIndexEdge[],
  expiresAt?: number,
  unchanged: ReadonlySet<string> = new Set(),
): NonNullable<TransactWriteCommand['input']['TransactItems']> {
  const sortKey = `R#${key}`;
  const removed = new Set(oldIndexKeys);
  const puts = newEdges.flatMap((edge) => {
    removed.delete(edge.pk);
    if (unchanged.has(edge.pk)) return [];
    return {
      Put: {
        TableName: tableName,
        Item: {
          PK: edge.pk,
          SK: sortKey,
          itemType: 'directoryIndex',
          indexName: edge.index,
          indexValue: edge.value,
          dirKey: key,
          ...(expiresAt ? { expiresAt } : {}),
        },
      },
    };
  });
  return [
    ...[...removed].map((pk) => ({ Delete: { TableName: tableName, Key: { PK: pk, SK: sortKey } } })),
    ...puts,
  ];
}

/** Holds while the stored record still names the edges that a mutation leaves unwritten. */
function sameEdgesCondition({ indexes, protoIndex }: Record<string, unknown>) {
  const proto = protoIndex === undefined ? 'attribute_not_exists(protoIndex)' : 'protoIndex = :protoIndex';
  return {
    ConditionExpression: `attribute_not_exists(expiresAt) AND #indexes = :indexes AND ${proto}`,
    ExpressionAttributeNames: { '#indexes': 'indexes' },
    ExpressionAttributeValues: {
      ':indexes': indexes,
      ...(protoIndex === undefined ? {} : { ':protoIndex': protoIndex }),
    },
  };
}

function documentClient(options: DynamoDbStoreOptions): DynamoDBDocumentClient {
  return options.documentClient
    ?? DynamoDBDocumentClient.from(new DynamoDBClient(options), options.documentClientConfig);
}

function kvItem(key: string, value: string, ttlSeconds?: number): Record<string, unknown> {
  const expiresAt = ttlEpochSeconds(ttlSeconds);
  return {
    PK: kvPk(key),
    SK: KV_SORT_KEY,
    itemType: 'kv',
    value,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function toDirectoryItem(record: IndexedDirectoryRecord, expiresAt?: number): Record<string, unknown> {
  const indexes = { ...record.indexes };
  // The DynamoDB document client drops this name when converting a nested map.
  const protoIndex = Object.hasOwn(indexes, '__proto__') ? indexes.__proto__ : undefined;
  delete indexes.__proto__;
  return {
    PK: directoryRecordPk(record.key),
    SK: DIRECTORY_RECORD_SORT_KEY,
    itemType: 'directoryRecord',
    dirKey: record.key,
    value: record.value,
    indexes,
    ...(protoIndex === undefined ? {} : { protoIndex }),
    ...(record.ttlSeconds ? { ttlSeconds: record.ttlSeconds } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function fromDirectoryItem(item: Record<string, unknown> | undefined): IndexedDirectoryRecord | null {
  if (!item || isExpired(item.expiresAt)) return null;
  if (typeof item.dirKey !== 'string' || typeof item.value !== 'string') return null;
  return {
    key: item.dirKey,
    value: item.value,
    indexes: directoryItemIndexes(item),
    ttlSeconds: typeof item.ttlSeconds === 'number' ? item.ttlSeconds : undefined,
  };
}

interface DirectoryIndexEdge {
  pk: string;
  index: string;
  value: string;
}

function indexEdges(indexes: IndexedDirectoryRecord['indexes']): DirectoryIndexEdge[] {
  const edges = new Map<string, DirectoryIndexEdge>();
  for (const [index, value] of Object.entries(indexes ?? {})) {
    for (const indexValue of normalizeIndexValues(value)) {
      const pk = directoryIndexPk(index, indexValue);
      edges.set(pk, { pk, index, value: indexValue });
    }
  }
  return [...edges.values()];
}

function itemIndexKeys(item: Record<string, unknown> | undefined): string[] {
  return indexEdges(directoryItemIndexes(item)).map(({ pk }) => pk);
}

function directoryItemIndexes(item: Record<string, unknown> | undefined): IndexedDirectoryRecord['indexes'] {
  const indexes = isRecord(item?.indexes) ? item.indexes : undefined;
  const protoIndex = item?.protoIndex;
  if (!indexes && protoIndex === undefined) return undefined;
  return normalizeIndexes({
    ...indexes,
    ...(protoIndex === undefined ? {} : { ['__proto__']: protoIndex }),
  });
}

function normalizeIndexes(indexes: Record<string, unknown>): Record<string, string | readonly string[]> {
  const normalized: Array<[string, string | readonly string[]]> = [];
  for (const [key, value] of Object.entries(indexes)) {
    if (typeof value === 'string') normalized.push([key, value]);
    if (Array.isArray(value)) normalized.push([key, value.filter((entry): entry is string => typeof entry === 'string')]);
  }
  return Object.fromEntries(normalized);
}

function normalizeIndexValues(value: string | readonly string[] | null | undefined): string[] {
  if (Array.isArray(value)) return value.filter((entry) => entry.length > 0);
  return typeof value === 'string' && value.length > 0 ? [value] : [];
}

function parseCanonicalNumber(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && String(parsed) === value ? parsed : undefined;
}

function ttlEpochSeconds(ttlSeconds: number | undefined): number | undefined {
  return typeof ttlSeconds === 'number' && ttlSeconds > 0
    ? Math.floor(Date.now() / 1000) + Math.floor(ttlSeconds)
    : undefined;
}

function isExpired(value: unknown): boolean {
  return typeof value === 'number' && value <= Math.floor(Date.now() / 1000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isConditionalCheckFailed(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'ConditionalCheckFailedException'
    || hasCancellationReason(error, 'ConditionalCheckFailed');
}

function hasCancellationReason(error: unknown, code: string): boolean {
  const candidate = error as {
    name?: unknown;
    CancellationReasons?: Array<{ Code?: unknown }>;
  } | null;
  return candidate?.name === 'TransactionCanceledException'
    && Array.isArray(candidate.CancellationReasons)
    && candidate.CancellationReasons.some((reason) => reason.Code === code);
}

function kvPk(key: string): string {
  return `KV#${key}`;
}

function directoryRecordPk(key: string): string {
  return `DIR#${key}`;
}

function directoryIndexPk(index: string, value: string): string {
  return `IDX#${index}#${value}`;
}
