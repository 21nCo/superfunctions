import type {
  AuthFnPruneExpiredAuthRecordsInput,
  AuthFnPruneExpiredAuthRecordsResult,
  AuthFnPruneExpiredInput,
  AuthFnPruneExpiredResult,
  AuthFnPluginRuntimeContext,
  AuthFnRuntimeConfig
} from '../types.js';
import { AuthFnValidationError } from './errors.js';
import { createPluginRuntimeContext } from '../plugin-runner.js';

/** Rows selected and removed per call when the caller sets no limit. */
export const AUTHFN_PRUNE_DEFAULT_LIMIT = 100;
/** Largest `limit` a caller can set. */
export const AUTHFN_PRUNE_MAX_LIMIT = 1000;
/**
 * Ids per delete statement. Cloudflare D1 allows 100 bound parameters per
 * statement, and each delete also binds its two cutoffs.
 */
const DELETE_CHUNK_SIZE = 50;

/**
 * Normalizes and validates the input of a prune call.
 */
export function resolvePruneInput(
  input: AuthFnPruneExpiredAuthRecordsInput,
  fallbackNow: () => Date = () => new Date()
): AuthFnPruneExpiredInput {
  const createdBefore = input?.createdBefore;
  if (!(createdBefore instanceof Date) || Number.isNaN(createdBefore.getTime())) {
    throw new AuthFnValidationError('createdBefore must be a valid Date', { field: 'createdBefore' });
  }
  const wallClock = fallbackNow();
  const suppliedNow = input.now === undefined ? wallClock : input.now;
  if (!(suppliedNow instanceof Date) || Number.isNaN(suppliedNow.getTime())) {
    throw new AuthFnValidationError('now must be a valid Date', { field: 'now' });
  }
  // A clock ahead of the server's would make live records look expired.
  const now = new Date(Math.min(suppliedNow.getTime(), wallClock.getTime()));
  const limit = input.limit === undefined ? AUTHFN_PRUNE_DEFAULT_LIMIT : input.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > AUTHFN_PRUNE_MAX_LIMIT) {
    throw new AuthFnValidationError(
      `limit must be a whole number from 1 to ${AUTHFN_PRUNE_MAX_LIMIT}`,
      { field: 'limit' }
    );
  }
  return { createdBefore: new Date(createdBefore.getTime()), now, limit };
}

/**
 * Deletes up to `limit` rows of one model that were created before
 * `createdBefore` and expired at or before `now`, oldest expiry first.
 *
 * Rows are selected by id and then deleted by id with the same two checks, so
 * a row that changed between the two steps (for example an OTP challenge
 * whose expiry was extended) is kept. A failed step leaves every other row
 * untouched and the call can be repeated. `hasMore` is true when more
 * eligible rows were found than `limit`.
 */
export async function pruneExpiredRows(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  model: string,
  input: AuthFnPruneExpiredInput
): Promise<AuthFnPruneExpiredResult> {
  const namespace = config.namespace ?? 'authfn';
  const eligible = [
    { field: 'expiresAt', operator: 'lte' as const, value: input.now },
    { field: 'createdAt', operator: 'lt' as const, value: input.createdBefore }
  ];
  const selected = await config.database.findMany<{ id: string }>({
    model,
    where: eligible,
    orderBy: [
      { field: 'expiresAt', direction: 'asc' },
      { field: 'id', direction: 'asc' }
    ],
    limit: input.limit + 1,
    select: ['id'],
    namespace
  });
  const ids = selected.slice(0, input.limit).map((row) => row.id);

  let deleted = 0;
  for (let start = 0; start < ids.length; start += DELETE_CHUNK_SIZE) {
    const removed = await config.database.deleteMany({
      model,
      where: [
        { field: 'id', operator: 'in', value: ids.slice(start, start + DELETE_CHUNK_SIZE) },
        ...eligible
      ],
      namespace
    });
    // Some adapters cannot report a count; treat that as nothing counted.
    deleted += Number.isFinite(removed) && removed > 0 ? removed : 0;
  }

  return { deleted, hasMore: selected.length > input.limit };
}

/**
 * Prunes expired browser sessions and, for each enabled plugin that stores
 * expiring records, those records. `limit` applies to each kind of record.
 */
export async function pruneExpiredAuthRecords(
  config: AuthFnRuntimeConfig,
  rawInput: AuthFnPruneExpiredAuthRecordsInput
): Promise<AuthFnPruneExpiredAuthRecordsResult> {
  const input = resolvePruneInput(rawInput);
  const context: AuthFnPluginRuntimeContext = createPluginRuntimeContext(config);
  const sessions = await pruneExpiredRows(config, 'sessions', input);
  const plugins: Record<string, AuthFnPruneExpiredResult> = Object.create(null);
  for (const plugin of config.plugins) {
    if (!plugin.pruneExpired) {
      continue;
    }
    const result = await plugin.pruneExpired(context, {
      createdBefore: new Date(input.createdBefore.getTime()),
      now: new Date(input.now.getTime()),
      limit: input.limit
    });
    const previous = plugins[plugin.name];
    plugins[plugin.name] = previous
      ? { deleted: previous.deleted + result.deleted, hasMore: previous.hasMore || result.hasMore }
      : result;
  }
  const results = [sessions, ...Object.values(plugins)];
  return {
    deleted: results.reduce((total, result) => total + result.deleted, 0),
    hasMore: results.some((result) => result.hasMore),
    sessions,
    plugins
  };
}
