import { randomBytes } from 'node:crypto';
import type { AuthFnRuntimeConfig, AuthFnSchemaDefinition } from 'authfn';
import { AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH } from 'authfn';

export const OAUTH_EVENTS_MODEL = 'oauth_provider_events';

/** The lifecycle transitions the provider records. */
export type OAuthLifecycleEventKind =
  | 'oauth.consent.granted'
  | 'oauth.consent.revoked'
  | 'oauth.refresh.rotated'
  | 'oauth.refresh.reuse_detected'
  | 'oauth.token.revoked';

/**
 * A committed lifecycle transition, carrying only identifiers: never a
 * credential, its hash, a code, a secret, a header, a cookie or request or
 * client metadata.
 */
export interface OAuthLifecycleEvent {
  /** Stable across reads; deliver idempotently by it. */
  id: string;
  kind: OAuthLifecycleEventKind;
  /** When the transition happened, by the provider's clock. */
  occurredAt: Date;
  userId: string;
  clientId: string;
  resource: string;
  /** The grant the transition acted on; null for consent events. */
  grantId: string | null;
  /** For `oauth.token.revoked`: the kind of token presented; otherwise null. */
  tokenKind: 'access' | 'refresh' | null;
}

/** Default and largest `limit` for `readOAuthLifecycleEvents`. */
export const OAUTH_EVENTS_DEFAULT_PAGE_SIZE = 100;
export const OAUTH_EVENTS_MAX_PAGE_SIZE = 500;

/**
 * How long a staged event whose commit row does not prove its outcome waits
 * before a read settles it from that row (see `readOAuthLifecycleEvents`).
 */
export const OAUTH_EVENT_SETTLE_MS = 5 * 60 * 1000;

interface Scope {
  database: AuthFnRuntimeConfig['database'];
  namespace?: string;
}

/**
 * The row whose `field` holding `claimId` proves the transition committed.
 * A `claimId` field is a claim, which is never undone, so any other value or a
 * missing row proves it did not. Any other field (a consent row's `id`, a
 * disconnect's `generation`) proves only a match, and only once the writer
 * has had `OAUTH_EVENT_SETTLE_MS` to settle the event itself.
 */
export interface EventWitness {
  model: string;
  id: string;
  field: string;
}

export interface StagedEventInput {
  kind: OAuthLifecycleEventKind;
  userId: string;
  clientId: string;
  resource: string;
  grantId?: string | null;
  tokenKind?: 'access' | 'refresh' | null;
  witness: EventWitness;
  claimId: string;
  now: Date;
}

interface EventRow {
  id: string;
  kind: OAuthLifecycleEventKind;
  userId: string;
  clientId: string;
  resource: string;
  grantId: string | null;
  tokenKind: 'access' | 'refresh' | null;
  witnessModel: string;
  witnessId: string;
  witnessField: string;
  claimId: string;
  occurredAt: Date;
  committedAt: Date | null;
  createdAt: Date;
}

export function createEventSchema(): AuthFnSchemaDefinition['schemas'] {
  const ref = (fieldName: string, required = true) => ({ type: 'string', required, fieldName, maxLength: 255 }) as const;
  const date = (fieldName: string, required = true) => ({ type: 'date', required, fieldName }) as const;
  return [{
    modelName: OAUTH_EVENTS_MODEL,
    fields: {
      id: ref('id'),
      kind: { type: 'string', required: true, fieldName: 'kind', maxLength: 64 },
      userId: { ...ref('user_id'), maxLength: AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH },
      clientId: ref('client_id'),
      resource: { type: 'string', required: true, fieldName: 'resource' },
      grantId: ref('grant_id', false),
      tokenKind: { type: 'string', required: false, fieldName: 'token_kind', maxLength: 16 },
      witnessModel: { type: 'string', required: true, fieldName: 'witness_model', maxLength: 64 },
      witnessId: ref('witness_id'),
      witnessField: { type: 'string', required: true, fieldName: 'witness_field', maxLength: 64 },
      claimId: { type: 'string', required: true, fieldName: 'claim_id', maxLength: 64 },
      occurredAt: date('occurred_at'),
      committedAt: date('committed_at', false),
      createdAt: date('created_at')
    },
    indexes: [{ name: 'idx_authfn_oauth_provider_events_user_id', fields: ['userId'] }]
  }];
}

function namespace(store: Scope): string {
  return store.namespace ?? 'authfn';
}

let sequence = 0;

/**
 * Sorts by staging time first (12 hex digits of milliseconds), then by this
 * process's staging order within the millisecond, then randomly.
 */
function createEventId(now: Date): string {
  sequence = (sequence + 1) % 0x100000000;
  const time = Math.max(0, now.getTime()).toString(16).padStart(12, '0');
  return `oev_${time}${sequence.toString(16).padStart(8, '0')}_${randomBytes(8).toString('hex')}`;
}

/** The row `stageEvent` inserts; the caller inserts it before the commit point. */
export function buildEventRow(input: StagedEventInput): EventRow {
  return {
    id: createEventId(input.now),
    kind: input.kind,
    userId: input.userId,
    clientId: input.clientId,
    resource: input.resource,
    grantId: input.grantId ?? null,
    tokenKind: input.tokenKind ?? null,
    witnessModel: input.witness.model,
    witnessId: input.witness.id,
    witnessField: input.witness.field,
    claimId: input.claimId,
    occurredAt: input.now,
    committedAt: null,
    createdAt: input.now
  };
}

function findEvent(store: Scope, id: string): Promise<EventRow | null> {
  return store.database.findOne<EventRow>({
    model: OAUTH_EVENTS_MODEL,
    where: [{ field: 'id', operator: 'eq', value: id }],
    namespace: namespace(store)
  });
}

/** Marks a pending event committed; true when it is committed (by this call or earlier). */
async function markCommitted(store: Scope, row: EventRow, now: Date): Promise<boolean> {
  await store.database.updateMany({
    model: OAUTH_EVENTS_MODEL,
    where: [{ field: 'id', operator: 'eq', value: row.id }, { field: 'committedAt', operator: 'eq', value: null }],
    data: { committedAt: now },
    namespace: namespace(store)
  });
  return Boolean((await findEvent(store, row.id))?.committedAt);
}

/** Drops a pending event; a committed one is kept. */
async function dropPending(store: Scope, id: string): Promise<void> {
  await store.database.deleteMany({
    model: OAUTH_EVENTS_MODEL,
    where: [{ field: 'id', operator: 'eq', value: id }, { field: 'committedAt', operator: 'eq', value: null }],
    namespace: namespace(store)
  });
}

/**
 * The writer's own settlement once its transition committed. Best effort: a
 * failure leaves the event pending for a read to settle from its commit row.
 * If a read already dropped it (the commit landed after `OAUTH_EVENT_SETTLE_MS`),
 * a committed copy with a fresh ID is recorded instead.
 */
export async function commitStagedEvent(
  store: Scope,
  row: EventRow,
  insert: (row: EventRow) => Promise<void>,
  now: Date
): Promise<void> {
  try {
    if (!(await markCommitted(store, row, now))) {
      await insert({ ...row, id: createEventId(now), committedAt: now });
    }
  } catch {
    // A read settles it from the commit row.
  }
}

/** The writer's own settlement when its transition did not commit; best effort. */
export async function abandonStagedEvent(store: Scope, row: EventRow): Promise<void> {
  try {
    await dropPending(store, row.id);
  } catch {
    // A read settles it from the commit row.
  }
}

type Settlement = 'committed' | 'dropped' | 'pending';

/** What the commit row says about a pending event; see `EventWitness`. */
async function witnessed(store: Scope, row: EventRow, now: Date): Promise<Settlement> {
  const witness = await store.database.findOne<Record<string, unknown>>({
    model: row.witnessModel,
    where: [{ field: 'id', operator: 'eq', value: row.witnessId }],
    namespace: namespace(store)
  });
  const value = witness?.[row.witnessField];
  const settled = now.getTime() - new Date(row.createdAt).getTime() >= OAUTH_EVENT_SETTLE_MS;
  if (row.witnessField === 'claimId') {
    if (value === row.claimId) return 'committed';
    return value === undefined || value === null ? (witness && !settled ? 'pending' : 'dropped') : 'dropped';
  }
  if (!settled) return 'pending';
  return value === row.claimId ? 'committed' : 'dropped';
}

async function settle(store: Scope, row: EventRow, now: Date): Promise<boolean> {
  const outcome = await witnessed(store, row, now);
  if (outcome === 'committed') return markCommitted(store, row, now);
  if (outcome === 'dropped') await dropPending(store, row.id);
  return false;
}

/**
 * Commits pending events whose commit row proves them right now, before a
 * write deletes or supersedes that row (a consent merged or removed, a new
 * disconnect generation).
 */
export async function commitWitnessedEvents(
  store: Scope,
  where: Array<{ field: string; operator: 'eq' | 'in'; value: unknown }>,
  now: Date
): Promise<void> {
  const pending = await store.database.findMany<EventRow>({
    model: OAUTH_EVENTS_MODEL,
    where: [...where, { field: 'committedAt', operator: 'eq', value: null }],
    namespace: namespace(store)
  });
  for (const row of pending) {
    const witness = await store.database.findOne<Record<string, unknown>>({ // NOSONAR S9382: few rows per triple
      model: row.witnessModel,
      where: [{ field: 'id', operator: 'eq', value: row.witnessId }],
      namespace: namespace(store)
    });
    if (witness?.[row.witnessField] === row.claimId) {
      await markCommitted(store, row, now); // NOSONAR S9382
    }
  }
}

function toEvent(row: EventRow): OAuthLifecycleEvent {
  return {
    id: row.id,
    kind: row.kind,
    occurredAt: new Date(row.occurredAt),
    userId: row.userId,
    clientId: row.clientId,
    resource: row.resource,
    grantId: row.grantId ?? null,
    tokenKind: row.tokenKind ?? null
  };
}

export interface ReadOAuthLifecycleEventsOptions {
  /** The `nextCursor` of the previous page; omit to start from the oldest undelivered event. */
  after?: string;
  /** Rows examined per page, 1 to `OAUTH_EVENTS_MAX_PAGE_SIZE`; default `OAUTH_EVENTS_DEFAULT_PAGE_SIZE`. */
  limit?: number;
  now?: () => Date;
}

export interface OAuthLifecycleEventPage {
  /** Committed, unacknowledged events, oldest staged first. */
  events: OAuthLifecycleEvent[];
  /** Pass as `after` for the next page; null once the pass is complete. */
  nextCursor: string | null;
}

/**
 * Reads committed lifecycle events not yet acknowledged, by event ID (which
 * starts with the staging time), up to `limit` stored rows per page, so a
 * page can hold fewer events than `limit` and still have a `nextCursor`.
 *
 * Every event is stored before its transition commits, under the same claim,
 * so a crash, a concurrent request or an unavailable audit sink cannot lose a
 * committed one, and one whose transition never committed is never returned.
 * A read settles the pending events it passes from their commit rows; an
 * event still in flight is skipped and found by a later pass.
 *
 * Delivery is at least once: deliver each event to your audit sink keyed by
 * its `id`, then `acknowledgeOAuthLifecycleEvents`. Until acknowledged an
 * event is returned again on every pass, with the same ID and content, which
 * is how delivery resumes after a sink outage or restart. Acknowledged events
 * are deleted; the provider keeps no other copy. Erasing a user
 * (`eraseOAuthUserData`) deletes their undelivered events.
 */
export async function readOAuthLifecycleEvents(
  store: Scope,
  options: ReadOAuthLifecycleEventsOptions = {}
): Promise<OAuthLifecycleEventPage> {
  const limit = options.limit ?? OAUTH_EVENTS_DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > OAUTH_EVENTS_MAX_PAGE_SIZE) {
    throw new RangeError(`limit must be an integer from 1 to ${OAUTH_EVENTS_MAX_PAGE_SIZE}`);
  }
  const now = options.now?.() ?? new Date();
  const rows = await store.database.findMany<EventRow>({
    model: OAUTH_EVENTS_MODEL,
    where: options.after === undefined ? [] : [{ field: 'id', operator: 'gt', value: options.after }],
    orderBy: [{ field: 'id', direction: 'asc' }],
    limit,
    namespace: namespace(store)
  });
  const events: OAuthLifecycleEvent[] = [];
  for (const row of rows) {
    if (row.committedAt || (await settle(store, row, now))) { // NOSONAR S9382: bounded page
      events.push(toEvent(row));
    }
  }
  return { events, nextCursor: rows.length < limit ? null : rows[rows.length - 1].id };
}

/** Rows deleted per statement, within every supported adapter's bind-parameter limit. */
const ACK_CHUNK_SIZE = 100;

/**
 * Removes delivered events by ID. Unknown or already acknowledged IDs are
 * ignored, and a pending event is never removed, so retrying is safe.
 */
export async function acknowledgeOAuthLifecycleEvents(store: Scope, ids: readonly string[]): Promise<void> {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string'))];
  for (let start = 0; start < unique.length; start += ACK_CHUNK_SIZE) {
    await store.database.deleteMany({ // NOSONAR S9382: bounded chunks
      model: OAUTH_EVENTS_MODEL,
      where: [
        { field: 'id', operator: 'in', value: unique.slice(start, start + ACK_CHUNK_SIZE) },
        { field: 'committedAt', operator: 'ne', value: null }
      ],
      namespace: namespace(store)
    });
  }
}
