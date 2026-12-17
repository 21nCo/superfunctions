import { createHash, randomBytes } from 'node:crypto';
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

interface Scope {
  database: AuthFnRuntimeConfig['database'];
  namespace?: string;
}

/**
 * What proves the transition committed, so a read can settle an event its
 * writer left pending:
 * - `claim`: the row `id` of `model` stores `claimId` in its `claimId`
 *   column. A claim is never undone, so another stored claim or a missing row
 *   proves it never will; an unclaimed row leaves the event pending.
 * - `generation`: the user, client and resource's disconnect row holds a
 *   generation other than `claimId`, the one the disconnect superseded. Only
 *   a disconnect moves it, and every disconnect from that generation shares
 *   the event, so a moved generation proves it; an unmoved one, or no row,
 *   leaves it pending.
 * - `writer`: only the writer settles it (an approval, which commits its event
 *   before it hands out the code).
 */
export type EventWitness =
  | { kind: 'claim'; model: string; id: string }
  | { kind: 'generation' }
  | { kind: 'writer' };

export interface StagedEventInput {
  /** A fixed ID, for an event several writers share; a fresh one otherwise. */
  id?: string;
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
      witnessModel: { type: 'string', required: false, fieldName: 'witness_model', maxLength: 64 },
      witnessId: ref('witness_id', false),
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

/** Generation-witnessed events of one disconnect transition share this ID. */
export function disconnectEventId(
  triple: { userId: string; clientId: string; resource: string },
  superseded: string,
  supersededAt: Date | null
): string {
  const time = Math.max(0, supersededAt?.getTime() ?? 0).toString(16).padStart(12, '0');
  const key = createHash('sha256')
    .update(JSON.stringify([triple.userId, triple.clientId, triple.resource, superseded]))
    .digest('hex');
  return `oev_${time}ffffffff_${key.slice(0, 32)}`;
}

/** The row `stageEvent` inserts; the caller inserts it before the commit point. */
export function buildEventRow(input: StagedEventInput): EventRow {
  return {
    id: input.id ?? createEventId(input.now),
    kind: input.kind,
    userId: input.userId,
    clientId: input.clientId,
    resource: input.resource,
    grantId: input.grantId ?? null,
    tokenKind: input.tokenKind ?? null,
    witnessModel: input.witness.kind === 'claim' ? input.witness.model : '',
    witnessId: input.witness.kind === 'claim' ? input.witness.id : '',
    witnessField: input.witness.kind,
    claimId: input.claimId,
    occurredAt: input.now,
    committedAt: null,
    createdAt: input.now
  };
}

export function findEvent(store: Scope, id: string): Promise<EventRow | null> {
  return store.database.findOne<EventRow>({
    model: OAUTH_EVENTS_MODEL,
    where: [{ field: 'id', operator: 'eq', value: id }],
    namespace: namespace(store)
  });
}

/**
 * Marks a pending event committed and reads it back: true once it is
 * committed, by this call or earlier, or already acknowledged (gone). Only a
 * `writer` event's own writer and a read that finds a `claim` event's claim
 * stored by someone else drop a pending row, so a missing row is an
 * acknowledged one wherever this is used. When the write fails, the read-back
 * still decides; when that fails too, its error is thrown.
 */
export async function markEventCommitted(store: Scope, id: string, now: Date): Promise<boolean> {
  try {
    await store.database.updateMany({
      model: OAUTH_EVENTS_MODEL,
      where: [{ field: 'id', operator: 'eq', value: id }, { field: 'committedAt', operator: 'eq', value: null }],
      data: { committedAt: now },
      namespace: namespace(store)
    });
  } catch {
    // It may have committed before its acknowledgement was lost: the read-back decides.
  }
  const row = await findEvent(store, id);
  return !row || Boolean(row.committedAt);
}

/** Drops a pending event; a committed one is kept. */
export async function dropPendingEvent(store: Scope, id: string): Promise<void> {
  await store.database.deleteMany({
    model: OAUTH_EVENTS_MODEL,
    where: [{ field: 'id', operator: 'eq', value: id }, { field: 'committedAt', operator: 'eq', value: null }],
    namespace: namespace(store)
  });
}

/**
 * Best-effort settlement of a `claim` or `generation` event by its writer once
 * the outcome is known; a failure leaves it pending for a read to settle from
 * its witness.
 */
export async function settleWitnessedEvent(store: Scope, id: string, committed: boolean, now: Date): Promise<void> {
  try {
    if (committed) {
      await markEventCommitted(store, id, now);
    } else {
      await dropPendingEvent(store, id);
    }
  } catch {
    // A read settles it from its witness.
  }
}

/**
 * The user, client and resource's current disconnect generation (as
 * `readGeneration`), or null without a disconnect row: no evidence of a
 * disconnect, as when its writes failed or the user is being erased.
 */
async function currentGeneration(store: Scope, row: EventRow): Promise<string | null> {
  const rows = await store.database.findMany<{ id: string; generation: string }>({
    model: 'oauth_provider_disconnects',
    where: [
      { field: 'userId', operator: 'eq', value: row.userId },
      { field: 'clientId', operator: 'eq', value: row.clientId },
      { field: 'resource', operator: 'eq', value: row.resource }
    ],
    namespace: namespace(store)
  });
  const [first] = rows.sort((a, b) => (a.id < b.id ? -1 : 1));
  return first?.generation ?? null;
}

type Settlement = 'committed' | 'dropped' | 'pending';

/** What the witness says about a pending event; see `EventWitness`. */
async function witnessed(store: Scope, row: EventRow): Promise<Settlement> {
  if (row.witnessField === 'generation') {
    const generation = await currentGeneration(store, row);
    return generation === null || generation === row.claimId ? 'pending' : 'committed';
  }
  if (row.witnessField !== 'claim') return 'pending';
  const witness = await store.database.findOne<{ claimId?: string | null }>({
    model: row.witnessModel,
    where: [{ field: 'id', operator: 'eq', value: row.witnessId }],
    namespace: namespace(store)
  });
  if (!witness) return 'dropped';
  if (witness.claimId === row.claimId) return 'committed';
  return witness.claimId ? 'dropped' : 'pending';
}

async function settle(store: Scope, row: EventRow, now: Date): Promise<boolean> {
  const outcome = await witnessed(store, row);
  if (outcome === 'committed') return markEventCommitted(store, row.id, now);
  if (outcome === 'dropped') await dropPendingEvent(store, row.id);
  return false;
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
 * Every event is stored before its transition commits and is bound to it
 * (see `EventWitness`), so a crash, a concurrent request or an unavailable
 * audit sink cannot lose a committed one, and one whose transition never
 * committed is never returned. A read settles the pending events it passes
 * from their witnesses; an event still in flight is skipped and found by a
 * later pass, and one whose transition failed stays pending, never returned,
 * until it is settled or its user is erased.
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
