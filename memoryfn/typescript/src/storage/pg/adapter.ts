import {
  requireScope, requireSourceReplace, requireSourceScope,
  type StorageAdapter, type MemoryScope, type MemoryUpdate, type MemoryDelete, type MemoryInsert, type MemoryRelationshipInsert,
  type SourceReplace, type SourceReplaceResult, type SourceReplaceSnapshot, type SourceScope, type SourceState,
} from '../adapter';
import { Memory, MemoryRelationship } from '../../core/types';
import { databaseHandle, isDatabaseHandle, maxBoundRows, type MemoryDatabase } from './database';
import { memories, memoryRelationships } from './schema';
import { and, eq, sql, isNull, or, arrayContains, inArray, is, type SQL } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

/** Lets the URL-owned adapter open its connection after a source write has validated and copied its input. */
export const sourceOpeners = new WeakMap<PostgresAdapter, () => Promise<void> | undefined>();

const capturedJson = new WeakMap<object, SQL>();

/** JSON captured during a lazy open is already encoded. Bind that text directly as a parameter. */
export function capturePostgresJson(value: unknown): Record<string, never> {
  const snapshot = {};
  capturedJson.set(snapshot, sql`${sql.param(JSON.stringify(value))}`);
  return snapshot;
}

function metadataValue(value: MemoryInsert['metadata']) {
  return value ? capturedJson.get(value) ?? value : value;
}

/**
 * Characters of row JSON per json parameter of a source replacement. The row
 * JSON holds only fixed-shape fields, and MAX_SOURCE_REPLACE_BYTES bounds the
 * embeddings it carries.
 */
const JSON_PART_LENGTH = 1 << 26;
/**
 * The spellings PostgreSQL's uuid input accepts: 32 hex digits, optionally with a
 * hyphen after any group of four, optionally wrapped in braces.
 */
const UUID = /^(?:\{(?:[0-9a-f]{4}-?){7}[0-9a-f]{4}\}|(?:[0-9a-f]{4}-?){7}[0-9a-f]{4})$/i;

/** `rows` in slices that one statement on `db` can bind; all of them in one slice on a Drizzle database. */
function slices<T>(db: unknown, rows: T[]): T[][] {
  const size = maxBoundRows(db);
  if (rows.length <= size) return [rows];
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, index) => rows.slice(index * size, (index + 1) * size));
}

/** Whether an error, or one that it wraps, is a unique conflict reported by PostgreSQL. */
function isUniqueConflict(error: any): boolean {
  for (let depth = 0; error && depth < 8; depth++, error = error.cause) if (error.code === '23505') return true;
  return false;
}

/**
 * Runs on a Drizzle database, used directly, or on a `@superfunctions/db`
 * database. We assume a Drizzle database is compatible with PostgresJsDatabase.
 */
export class PostgresAdapter implements StorageAdapter {
  readonly embeddingDimensions = 1536;
  private resolved?: PostgresJsDatabase<any>;
  /** Fixed at construction: only the exact built-in class with its built-in search declares; a subclass opts in through the getter. */
  private declared = Object.getPrototypeOf(this) === PostgresAdapter.prototype && this.searchVectors === builtInPostgresSearch;

  /**
   * On a Drizzle database that the caller owns.
   * @deprecated Pass a `@superfunctions/db` database, here or as `storage.database` of `memoryfn()`. A Drizzle database keeps working.
   */
  constructor(database: PostgresJsDatabase<any>, dispose?: () => Promise<void>);
  /** On a `@superfunctions/db` database on Postgres. The caller owns its connection. */
  constructor(database: PostgresJsDatabase<any> | MemoryDatabase, dispose?: () => Promise<void>);
  /** Leaves `database` untouched, so one that cannot run on Postgres is refused at the first query; `memoryfn()` refuses it at once. */
  constructor(private readonly database: PostgresJsDatabase<any> | MemoryDatabase, private readonly dispose?: () => Promise<void>) {}

  /** Decided once, at the first use. Whatever is not clearly a `@superfunctions/db` database is used as given. */
  private get db(): PostgresJsDatabase<any> {
    const { database } = this;
    return this.resolved ??= typeof database === 'object' && database !== null && 'transaction' in database && !('select' in database)
      ? databaseHandle(database) : database as PostgresJsDatabase<any>;
  }

  /**
   * Runs a write in a transaction when it takes several statements, and always on
   * a `@superfunctions/db` database: a row that its driver returns in a form
   * MemoryFn cannot read then fails the call with nothing stored. `operation`
   * must therefore map its rows itself.
   */
  private write<T>(operation: (db: PostgresJsDatabase<any>) => Promise<T>, several = false): Promise<T> {
    return several || isDatabaseHandle(this.db) ? this.db.transaction(tx => operation(tx as unknown as PostgresJsDatabase<any>)) : operation(this.db);
  }

  async transaction<T>(operation: (storage: StorageAdapter) => Promise<T>): Promise<T> {
    return this.db.transaction(async tx => {
      const scoped = new PostgresAdapter(tx as unknown as PostgresJsDatabase<any>);
      scoped.declared = scoped.declared && this.excludesSources === true;
      return operation(scoped);
    });
  }

  async close(): Promise<void> { await this.dispose?.(); }

  async insertMemories(memoryInputs: MemoryInsert[]): Promise<Memory[]> {
    if (memoryInputs.length === 0) return [];

    for (const input of memoryInputs) requireScope(input.tenantId, input.containerTags);
    const now = new Date();
    const values = memoryInputs.map(input => {
      const row = this.toRow(input, now);
      return { ...row, metadata: metadataValue(row.metadata) };
    });

    return this.write(async db => {
      const rows: Array<typeof memories.$inferSelect> = [];
      for (const slice of slices(db, values)) rows.push(...await db.insert(memories).values(slice).returning());
      return rows.map(this.mapToDomain);
    }, values.length > maxBoundRows(this.db));
  }

  /** Maps a domain insert to schema values; source columns are never taken from the input. */
  private toRow(m: MemoryInsert, now: Date) {
    return {
      // id is autogenerated if not present, but we prefer letting DB generate it or using what's passed
      ...(m.id ? { id: m.id } : {}),
      tenantId: m.tenantId,
      containerTags: [...m.containerTags],
      type: m.type || 'conversational',
      content: m.content || '',
      embedding: m.embedding || null,
      metadata: m.metadata || {},
      isLatest: m.isLatest ?? true,
      createdAt: m.createdAt ? new Date(m.createdAt) : now,
      updatedAt: m.updatedAt ? new Date(m.updatedAt) : now,
    };
  }

  async insertRelationships(relationships: MemoryRelationshipInsert[]): Promise<MemoryRelationship[]> {
    if (relationships.length === 0) return [];
    for (const relationship of relationships) requireScope(relationship.tenantId, relationship.containerTags);

    const now = new Date();
    const values = relationships.map(r => ({
      ...(r.id ? { id: r.id } : {}),
      fromId: r.fromId,
      toId: r.toId,
      type: r.type || 'extends',
      confidence: r.confidence ?? 1.0,
      reasoning: r.reasoning,
      createdAt: r.createdAt ? new Date(r.createdAt) : now,
    }));

    return this.db.transaction(async tx => {
      const ids = [...new Set(values.flatMap(value => [value.fromId, value.toId]))].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      // The row locks order this insert with source writes, so the read must reach the connection, never a cache.
      const byId = new Map<string, typeof memories.$inferSelect>();
      for (const slice of slices(tx, ids)) {
        const rows = await tx.select().from(memories).where(and(inArray(memories.id, slice), isNull(memories.deletedAt))).orderBy(memories.id).for('update').$withCache(false);
        for (const row of rows) byId.set(row.id, row);
      }
      for (const [index, value] of values.entries()) {
        const from = byId.get(value.fromId); const to = byId.get(value.toId);
        const scope = relationships[index];
        const inScope = (memory: typeof from) => memory
          && memory.tenantId === scope.tenantId
          && scope.containerTags.every(tag => memory.containerTags.includes(tag));
        if (!inScope(from) || !inScope(to)) throw new Error('MEMORY_RELATION_SCOPE_INVALID');
      }
      const inserted: Array<typeof memoryRelationships.$inferSelect> = [];
      for (const slice of slices(tx, values)) inserted.push(...await tx.insert(memoryRelationships).values(slice).returning());
      return inserted.map(r => ({
        id: r.id,
        fromId: r.fromId,
        toId: r.toId,
        type: r.type as any,
        confidence: r.confidence,
        reasoning: r.reasoning || undefined,
        createdAt: r.createdAt.getTime(),
      }));
    }).catch(error => {
      if (isUniqueConflict(error)) throw new Error("MEMORY_RELATION_EXISTS", { cause: error });
      throw error;
    });
  }

  /**
   * Fixed for the adapter's lifetime: declared only by the built-in class
   * whose searchVectors was the built-in one at construction. A subclass is
   * undeclared and opts in by overriding this getter (and must then honour
   * excludeSources). A transaction's adapter is declared only when its own
   * search is the built-in one and its parent is declared when it opens.
   */
  get excludesSources(): boolean {
    return this.declared;
  }

  async searchVectors(params: {
    tenantId: string;
    embedding: number[];
    containerTags: string[];
    filters?: Record<string, any>;
    topK: number;
    threshold?: number;
    excludeSources?: boolean;
  }): Promise<Memory[]> {
    requireScope(params.tenantId, params.containerTags);
    const { tenantId, embedding, containerTags, topK, threshold } = params;

    // pgvector cosine similarity operator is <=>
    // We want to sort by distance ascending (closest first)
    // distance = 1 - similarity
    // To filter by threshold (similarity), distance should be <= (1 - threshold)
    
    const similarity = sql<number>`1 - (${memories.embedding} <=> ${JSON.stringify(embedding)}::vector)`;
    
    let query = this.db.select({
      memory: memories,
      similarity: similarity
    })
    .from(memories);

    // Build Where Clauses
    const conditions = [eq(memories.tenantId, tenantId), isNull(memories.deletedAt), eq(memories.isLatest, true)];
    if (params.excludeSources) conditions.push(isNull(memories.sourceKey));

    // All supplied tags constrain retrieval within the explicit tenant.
    if (containerTags && containerTags.length > 0) {
      conditions.push(arrayContains(memories.containerTags, containerTags));
    }

    if (threshold !== undefined) {
        conditions.push(sql`(${memories.embedding} <=> ${JSON.stringify(embedding)}::vector) <= ${1 - threshold}`);
    }

    if (params.filters) {
        // Simple metadata exact match support
        for (const [key, value] of Object.entries(params.filters)) {
            // JSONB containment @>
            const json = capturedJson.get(value) ?? sql.param({ [key]: value }, memories.metadata);
            conditions.push(sql`${memories.metadata} @> ${json}`);
        }
    }

    if (conditions.length > 0) {
        query = query.where(and(...conditions)) as any;
    }

    const results = await query
        .orderBy(sql`${memories.embedding} <=> ${JSON.stringify(embedding)}::vector ASC`)
        .limit(topK);

    return results.map(r => this.mapToDomain(r.memory));
  }


  private scope(input: MemoryScope & { id: string }) {
    requireScope(input.tenantId, input.containerTags);
    return and(eq(memories.id, input.id), eq(memories.tenantId, input.tenantId),
      input.containerTags.length ? arrayContains(memories.containerTags, input.containerTags) : undefined);
  }

  async getMemory(input: MemoryScope & { id: string }): Promise<Memory | null> {
    const [row] = await this.db.select().from(memories).where(and(this.scope(input), isNull(memories.deletedAt))).limit(1);
    return row ? this.mapToDomain(row) : null;
  }

  async updateMemory(input: MemoryUpdate): Promise<Memory> {
    const [memory] = await this.write(async db => (await db.update(memories).set({
      content: input.changes.content, embedding: input.changes.embedding,
      ...(input.changes.metadata === undefined ? {} : { metadata: metadataValue(input.changes.metadata) }),
      ...(input.changes.isLatest === undefined ? {} : { isLatest: input.changes.isLatest }),
      revision: sql`${memories.revision} + 1`, updatedAt: new Date(),
    }).where(and(this.scope(input), isNull(memories.deletedAt), eq(memories.revision, input.expectedRevision))).returning()).map(this.mapToDomain));
    if (!memory) throw new Error('MEMORY_REVISION_CONFLICT');
    return memory;
  }

  async deleteMemory(input: MemoryDelete): Promise<void> {
    const scope = this.scope(input);
    await this.db.transaction(async tx => {
      const [current] = await tx.select().from(memories).where(scope).for('update');
      if (!current) throw new Error('MEMORY_NOT_FOUND');
      if (current.deletedAt != null) return;
      if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) throw new Error('MEMORY_REVISION_CONFLICT');
      await tx.update(memories).set({ content: '', embedding: null, metadata: {}, isLatest: false,
        deletedAt: new Date(), updatedAt: new Date(), revision: sql`${memories.revision} + 1` }).where(scope);
      await tx.delete(memoryRelationships).where(or(eq(memoryRelationships.fromId, input.id), eq(memoryRelationships.toId, input.id)));
    });
  }

  /**
   * The source's distinct tags as a CTE named source_tags, bound once in the
   * column's own array encoding. Every source statement carries it and
   * liveSource reads it, so a statement sends each tag once however often the
   * caller repeats it or the statement matches it.
   */
  private sourceTags(db: PostgresJsDatabase<any>, scope: SourceScope) {
    return db.$with('source_tags', {}).as(sql`SELECT ${sql.param([...new Set(scope.containerTags)], memories.containerTags)}::text[] AS tags`);
  }

  /** Live chunks of exactly this tenant, tag set (as a set) and source key; the statement must carry sourceTags. */
  private liveSource(scope: SourceScope) {
    const tagSet = sql`(SELECT tags FROM source_tags)`;
    return and(eq(memories.tenantId, scope.tenantId), eq(memories.sourceKey, scope.sourceKey), isNull(memories.deletedAt),
      sql`${memories.containerTags} @> ${tagSet}`, sql`${memories.containerTags} <@ ${tagSet}`);
  }

  /**
   * Runs `operation` in a transaction that holds the source's advisory lock until
   * the top-level transaction ends, so writes to one (tenant, source key) are
   * serialized across connections. A new transaction runs at READ COMMITTED, so
   * statements after the lock see chunks committed while it waited. A savepoint
   * inherits the enclosing isolation level, and any other level is rejected
   * before a write: its snapshot can predate the previous holder's commit.
   *
   * It then row-locks the source's live chunks (in id order, like
   * insertRelationships), waiting for any transaction that holds one, such as a
   * relationship insert. The write statement that follows therefore takes its
   * snapshot after that transaction committed and removes its relationships too;
   * later relationship inserts wait on the row lock and then find a tombstone.
   *
   * The advisory and row locks are re-entrant within one session, so they do not
   * order writes made through one transaction (by any adapter or savepoint on
   * it). `operation` must therefore make its whole change in one statement:
   * statements of one session run one at a time and each sees the session's
   * earlier writes.
   *
   * The lock key is (tenant, source key) as the issue specifies, so sources that
   * share a key but differ in tags share one lock by design. A caller transaction
   * that writes several sources must take them in one consistent order over
   * (tenant ID, source key), for example sorted by tenant ID and then source key;
   * with opposite orders PostgreSQL detects the deadlock and aborts one of the
   * transactions, and the caller reruns that whole transaction.
   *
   * A caller-owned drizzle cache must not change this: the row-lock read
   * bypasses the cache, and every write is followed by an empty DELETE builder
   * on memory_relationships. drizzle invalidates only a builder's target table,
   * so the relationship delete inside the write's CTE would leave cached
   * relationship reads stale.
   */
  private async withSourceLock<T>(scope: SourceScope, operation: (tx: PostgresJsDatabase<any>) => Promise<T>): Promise<T> {
    const opening = sourceOpeners.get(this)?.();
    if (opening) await opening;
    const locked = async (tx: PostgresJsDatabase<any>) => {
      const [setting] = await tx.execute<{ isolation: string }>(sql`SELECT current_setting('transaction_isolation') AS isolation`);
      if (setting?.isolation !== 'read committed') throw new Error('MEMORY_SOURCE_ISOLATION_UNSUPPORTED');
      // The key is built from the values as the server received them, so it names the stored source.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(json_build_array(${scope.tenantId}::text, ${scope.sourceKey}::text)::text, 0))`);
      await tx.with(this.sourceTags(tx, scope)).select({ id: memories.id }).from(memories).where(this.liveSource(scope))
        .orderBy(memories.id).for('update').$withCache(false);
      const result = await operation(tx);
      await tx.delete(memoryRelationships).where(sql`false`);
      return result;
    };
    return is(this.db, PgTransaction)
      ? this.db.transaction(tx => locked(tx as unknown as PostgresJsDatabase<any>))
      : this.db.transaction(tx => locked(tx as unknown as PostgresJsDatabase<any>), { isolationLevel: 'read committed' });
  }

  /** Column values that clear and soft-delete a source chunk. */
  private tombstone(now: Date) {
    return { content: '', embedding: null, metadata: {}, isLatest: false, deletedAt: now, updatedAt: now, revision: sql`${memories.revision} + 1` };
  }

  /**
   * Common table expressions that clear and soft-delete every live chunk of the
   * source and drop their relationships. PostgreSQL runs data-modifying CTEs to
   * completion as part of the statement that carries them.
   */
  private tombstoneSource(tx: PostgresJsDatabase<any>, scope: SourceScope, now: Date) {
    const tombstoned = tx.$with('source_tombstoned').as(tx.update(memories).set(this.tombstone(now))
      .where(this.liveSource(scope)).returning({ id: memories.id }));
    const ids = tx.select({ id: tombstoned.id }).from(tombstoned);
    const unlinked = tx.$with('source_unlinked').as(tx.delete(memoryRelationships)
      .where(or(inArray(memoryRelationships.fromId, ids), inArray(memoryRelationships.toId, ids))).returning({ id: memoryRelationships.id }));
    return { tombstoned, unlinked };
  }

  /**
   * Tombstones the source in one statement and returns how many chunks it removed.
   * The statement is an UPDATE builder so a drizzle cache sees the mutation of
   * `memories` (a SELECT over data-modifying CTEs would be cached as a read).
   * The live chunks are selected once, in a CTE that the relationship delete
   * and the UPDATE both read: the advisory and row locks held by
   * withSourceLock keep that set fixed.
   */
  private async clearSource(tx: PostgresJsDatabase<any>, scope: SourceScope, now: Date): Promise<number> {
    const live = tx.$with('source_live').as(tx.select({ id: memories.id }).from(memories).where(this.liveSource(scope)));
    const ids = tx.select({ id: live.id }).from(live);
    const unlinked = tx.$with('source_unlinked').as(tx.delete(memoryRelationships)
      .where(or(inArray(memoryRelationships.fromId, ids), inArray(memoryRelationships.toId, ids))).returning({ id: memoryRelationships.id }));
    const rows = await tx.with(this.sourceTags(tx, scope), live, unlinked).update(memories).set(this.tombstone(now))
      .where(inArray(memories.id, ids)).returning({ id: memories.id });
    return rows.length;
  }

  /**
   * Bypasses a caller-owned drizzle cache: a read inside a transaction could
   * otherwise publish state that never commits.
   */
  async getSourceState(input: SourceScope): Promise<SourceState | null> {
    return this.sourceState(this.db, requireSourceScope(input).scope);
  }

  private async sourceState(db: PostgresJsDatabase<any>, scope: SourceScope): Promise<SourceState | null> {
    const rows = await db.with(this.sourceTags(db, scope)).select({ contentHash: memories.contentHash, chunkCount: sql<number>`count(*)::int` })
      .from(memories).where(this.liveSource(scope)).groupBy(memories.contentHash).$withCache(false);
    if (!rows.length) return null;
    return {
      contentHash: rows.length === 1 ? rows[0].contentHash : null,
      chunkCount: rows.reduce((total, row) => total + Number(row.chunkCount), 0),
    };
  }

  async replaceSource(input: SourceReplace): Promise<Memory[]> {
    const replacement = this.replacement(input);
    return this.withSourceLock(replacement.scope, tx => this.writeSource(tx, replacement));
  }

  /**
   * The state is read after withSourceLock's advisory and row locks, so a
   * replacement committed by another connection while this call waited is
   * seen. Two calls made concurrently through one transaction can both find
   * the source changed and both write; each write is still one statement, so
   * exactly one chunk set stays live.
   */
  async replaceSourceIfChanged(input: SourceReplace): Promise<SourceReplaceResult> {
    const replacement = this.replacement(input);
    return this.withSourceLock(replacement.scope, async (tx): Promise<SourceReplaceResult> => {
      const state = await this.sourceState(tx, replacement.scope);
      if (state && state.contentHash === replacement.contentHash) return { unchanged: true, state };
      return { unchanged: false, memories: await this.writeSource(tx, replacement) };
    });
  }

  /** Validates a replacement and builds its rows before any statement. */
  private replacement(input: SourceReplace) {
    const { scope, contentHash, chunks }: SourceReplaceSnapshot = requireSourceReplace(input);
    // The id column is a uuid, so the row JSON carries only fixed-size ids.
    if (chunks.some(chunk => chunk.id !== undefined && !UUID.test(chunk.id))) throw new Error('MEMORY_SOURCE_CHUNK_INVALID');
    const now = new Date();
    return { scope, contentHash, now, values: chunks.map(chunk => this.toRow(chunk, now)) };
  }

  /** The replacement's one write statement; the caller holds withSourceLock. */
  private async writeSource(tx: PostgresJsDatabase<any>, { scope, contentHash, now, values }: ReturnType<PostgresAdapter['replacement']>): Promise<Memory[]> {
    if (!values.length) { await this.clearSource(tx, scope, now); return []; }
    const { tombstoned, unlinked } = this.tombstoneSource(tx, scope, now);
    const rows = await tx.with(this.sourceTags(tx, scope), tombstoned, unlinked).insert(memories).select(this.replacementRows(tx, scope, contentHash, values)).returning();
    return rows.map(row => this.mapToDomain(row)).sort((left, right) => left.chunkIndex! - right.chunkIndex!);
  }

  /**
   * A SELECT of the replacement rows in one statement. The tenant, source key
   * and content hash are bound once; the container tags are rebuilt in the given
   * order (repeats included) from source_tags and their positions in it.
   * Each chunk's type, content and metadata travel as their own parameters,
   * unescaped, as in a per-column insert: at most 3 x MAX_SOURCE_CHUNKS binds.
   * More chunks than one statement can bind on `tx` travel as text arrays.
   * The other fields (chunk index, id, embedding, is_latest, timestamps) travel
   * as JSON arrays in json parameters of at most JSON_PART_LENGTH characters,
   * joined to the text by chunk index. Columns follow the table order drizzle
   * inserts in.
   */
  private replacementRows(tx: PostgresJsDatabase<any>, scope: SourceScope, contentHash: string, values: Array<ReturnType<PostgresAdapter['toRow']>>) {
    const packed = values.length > maxBoundRows(tx);
    const text: SQL[] = [];
    const parts: string[][] = [[]];
    let partLength = 0;
    values.forEach((row, chunkIndex) => {
      if (!packed) text.push(sql`(${sql.raw(String(chunkIndex))}, ${row.type}::text, ${row.content}::text, ${JSON.stringify(row.metadata)}::text::jsonb)`);
      const json = JSON.stringify([chunkIndex, row.id ?? null, row.embedding ? JSON.stringify(row.embedding) : null,
        row.isLatest, row.createdAt.toISOString(), row.updatedAt.toISOString()]);
      if (partLength && partLength + json.length > JSON_PART_LENGTH) { parts.push([]); partLength = 0; }
      parts[parts.length - 1].push(json); partLength += json.length + 1;
    });
    const partValues = sql.join(parts.map(part => sql`(${`[${part.join(',')}]`}::text::json)`), sql`, `);
    const position = new Map([...new Set(scope.containerTags)].map((tag, index) => [tag, index + 1]));
    const positions = `{${scope.containerTags.map(tag => position.get(tag)).join(',')}}`;
    const fields = ['chunk_index', 'id', 'embedding', 'is_latest', 'created_at', 'updated_at']
      .map((name, index) => sql.raw(`'${name}', e->${index}`));
    return sql`SELECT coalesce(r.id, gen_random_uuid()), ${scope.tenantId}::text,
      ARRAY(SELECT s.tags[x.p] FROM source_tags AS s CROSS JOIN unnest(${positions}::int[]) WITH ORDINALITY AS x(p, o) ORDER BY x.o),
      t.type, t.content, r.embedding,
      t.metadata, 1, r.deleted_at, r.is_latest, r.created_at, r.updated_at, ${scope.sourceKey}::text, ${contentHash}::text, r.chunk_index
      FROM (VALUES ${partValues}) AS part(rows) CROSS JOIN json_array_elements(part.rows) AS e
      CROSS JOIN json_populate_record(NULL::${memories}, json_build_object(${sql.join(fields, sql`, `)})) AS r
      JOIN (${packed ? this.packedText(values) : sql`VALUES ${sql.join(text, sql`, `)}`}) AS t(chunk_index, type, content, metadata) ON t.chunk_index = r.chunk_index`;
  }

  /** The chunk index, type, content and metadata of every row, from text arrays that each hold about JSON_PART_LENGTH characters at most. */
  private packedText(values: Array<ReturnType<PostgresAdapter['toRow']>>): SQL {
    const parts: Array<{ first: number; length: number; columns: [string[], string[], string[]] }> = [];
    values.forEach((row, chunkIndex) => {
      const fields = [row.type, row.content, JSON.stringify(row.metadata)];
      const length = fields.reduce((total, field) => total + field.length, 0);
      let part = parts[parts.length - 1];
      if (!part || part.length + length > JSON_PART_LENGTH) parts.push(part = { first: chunkIndex, length: 0, columns: [[], [], []] });
      part.length += length;
      fields.forEach((field, column) => part.columns[column].push(field));
    });
    const arrays = parts.map(({ first, columns }) =>
      sql`(${sql.raw(String(first))}, ${sql.join(columns.map(column => sql`${sql.param(column, memories.containerTags)}::text[]`), sql`, `)})`);
    return sql`SELECT p.first + u.position - 1, u.type, u.content, u.metadata::jsonb
      FROM (VALUES ${sql.join(arrays, sql`, `)}) AS p(first, types, contents, metadata)
      CROSS JOIN unnest(p.types, p.contents, p.metadata) WITH ORDINALITY AS u(type, content, metadata, position)`;
  }

  async deleteSource(input: SourceScope): Promise<number> {
    const { scope } = requireSourceScope(input);
    return this.withSourceLock(scope, tx => this.clearSource(tx, scope, new Date()));
  }

  private mapToDomain(row: typeof memories.$inferSelect): Memory {
    return {
      id: row.id,
      tenantId: row.tenantId,
      containerTags: row.containerTags,
      type: row.type as any,
      content: row.content,
      embedding: row.embedding,
      metadata: row.metadata as Record<string, any>,
      isLatest: row.isLatest,
      revision: row.revision,
      deletedAt: row.deletedAt?.getTime() ?? null,
      createdAt: row.createdAt.getTime(),
      updatedAt: row.updatedAt.getTime(),
      ...(row.sourceKey == null ? {} : {
        sourceKey: row.sourceKey,
        ...(row.contentHash == null ? {} : { contentHash: row.contentHash }),
        ...(row.chunkIndex == null ? {} : { chunkIndex: row.chunkIndex }),
      }),
    };
  }
}

/** The built-in search, captured once at module load; adapters compare against it when constructed. */
const builtInPostgresSearch = PostgresAdapter.prototype.searchVectors;
