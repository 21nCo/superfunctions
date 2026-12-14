import { describe, expect, it } from 'vitest';
import { authFnEmailOtpPlugin } from '@authfn/email-otp';
import { authFnPasswordPlugin } from '@authfn/password';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { wrapWithRowLevelNamespace } from '../../../../packages/db/src/adapter/row-level-namespace.js';
import { authfn, authFnPlugins, type AuthFnServer } from '../index.js';

type Database = ReturnType<typeof createDatabase>;

/** Tenants share one store and are isolated by AuthFn's namespace. */
function createDatabase() {
  return wrapWithRowLevelNamespace(memoryAdapter({ debug: false }), {
    enabled: true,
    columnName: '__ns',
    mandatory: true
  });
}

const NOW = new Date('2026-06-01T00:00:00.000Z');
const CUTOFF = new Date('2026-05-01T00:00:00.000Z');
const BEFORE_CUTOFF = new Date('2026-04-30T23:59:59.999Z');
const DAY_MS = 86_400_000;

function createApp(namespace: string, emailOtp: boolean) {
  const plugins = emailOtp
    ? authFnPlugins(authFnEmailOtpPlugin())
    : authFnPlugins(authFnPasswordPlugin());
  return authfn({ namespace, plugins });
}

function createServer(database: Database, namespace = 'authfn', emailOtp = true): AuthFnServer {
  return createApp(namespace, emailOtp).createServer({
    database,
    pluginRuntime: emailOtp
      ? { emailOtp: { delivery: { send: async () => ({ sent: true }) } } }
      : undefined
  });
}

async function addSession(
  database: Database,
  id: string,
  times: { createdAt: Date; expiresAt: Date },
  namespace = 'authfn'
): Promise<void> {
  await database.create({
    model: 'sessions',
    namespace,
    data: {
      id,
      userId: `test-user-${id}`,
      tokenHash: `test-token-hash-${id}`,
      methods: ['password'],
      expiresAt: times.expiresAt,
      createdAt: times.createdAt,
      updatedAt: times.createdAt
    }
  });
}

async function addChallenge(
  database: Database,
  id: string,
  times: { createdAt: Date; expiresAt: Date; email?: string },
  namespace = 'authfn'
): Promise<void> {
  await database.create({
    model: 'otp_challenges',
    namespace,
    data: {
      id,
      purpose: 'sign-in',
      email: times.email ?? `${id}@example.com`,
      codeHash: 'test-code-hash',
      attemptCount: 0,
      expiresAt: times.expiresAt,
      createdAt: times.createdAt,
      updatedAt: times.createdAt
    }
  });
}

async function ids(database: Database, model: string, namespace = 'authfn'): Promise<string[]> {
  const rows = await database.findMany<{ id: string }>({
    model,
    namespace,
    orderBy: [{ field: 'id', direction: 'asc' }]
  });
  return rows.map((row) => row.id);
}

const old = { createdAt: new Date('2026-03-01T00:00:00.000Z'), expiresAt: new Date('2026-03-08T00:00:00.000Z') };

describe('authfn pruneExpiredAuthRecords', () => {
  it('removes expired records past the cutoff and keeps active, recent and other-namespace rows', async () => {
    const database = createDatabase();
    const server = createServer(database);
    createServer(database, 'other');
    await addSession(database, 'expired-old', old);
    await addSession(database, 'active-old', { ...old, expiresAt: new Date(NOW.getTime() + DAY_MS) });
    await addSession(database, 'expired-recent', {
      createdAt: new Date('2026-05-20T00:00:00.000Z'),
      expiresAt: new Date('2026-05-21T00:00:00.000Z')
    });
    await addSession(database, 'other-ns', old, 'other');
    await addChallenge(database, 'expired-old', old);
    await addChallenge(database, 'active-old', {
      createdAt: new Date(old.createdAt.getTime() + DAY_MS),
      expiresAt: new Date(NOW.getTime() + DAY_MS)
    });
    await addChallenge(database, 'expired-recent', {
      createdAt: new Date('2026-05-20T00:00:00.000Z'),
      expiresAt: new Date('2026-05-21T00:00:00.000Z')
    });
    await addChallenge(database, 'other-ns', old, 'other');

    const result = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW });

    expect(result).toEqual({
      deleted: 2,
      hasMore: false,
      sessions: { deleted: 1, hasMore: false },
      plugins: { emailOtp: { deleted: 1, hasMore: false } }
    });
    expect(await ids(database, 'sessions')).toEqual(['active-old', 'expired-recent']);
    expect(await ids(database, 'otp_challenges')).toEqual(['active-old', 'expired-recent']);
    expect(await ids(database, 'sessions', 'other')).toEqual(['other-ns']);
    expect(await ids(database, 'otp_challenges', 'other')).toEqual(['other-ns']);
  });

  it('applies the exact cutoff and expiry boundaries', async () => {
    const database = createDatabase();
    const server = createServer(database);
    const expiredAtNow = { createdAt: BEFORE_CUTOFF, expiresAt: NOW };
    await addSession(database, 'a-created-just-before', expiredAtNow);
    await addSession(database, 'b-created-at-cutoff', { ...expiredAtNow, createdAt: CUTOFF });
    await addSession(database, 'c-expires-after-now', {
      ...expiredAtNow,
      expiresAt: new Date(NOW.getTime() + 1)
    });

    await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW });

    expect(await ids(database, 'sessions')).toEqual(['b-created-at-cutoff', 'c-expires-after-now']);
  });

  it('removes revoked sessions only once they have expired', async () => {
    const database = createDatabase();
    const server = createServer(database);
    await addSession(database, 'revoked-active', { ...old, expiresAt: new Date(NOW.getTime() + DAY_MS) });
    await addSession(database, 'revoked-expired', old);
    for (const id of ['revoked-active', 'revoked-expired']) {
      await database.update({
        model: 'sessions',
        namespace: 'authfn',
        where: [{ field: 'id', operator: 'eq', value: id }],
        data: { revokedAt: old.createdAt }
      });
    }

    await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW });

    expect(await ids(database, 'sessions')).toEqual(['revoked-active']);
  });

  it('caps each batch and converges when repeated', async () => {
    const database = createDatabase();
    const server = createServer(database);
    for (let index = 0; index < 5; index += 1) {
      await addSession(database, `session-${index}`, old);
    }
    await addChallenge(database, 'challenge-0', old);

    const first = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW, limit: 2 });
    expect(first.sessions).toEqual({ deleted: 2, hasMore: true });
    expect(first.plugins.emailOtp).toEqual({ deleted: 1, hasMore: false });
    expect(first.hasMore).toBe(true);
    expect(await ids(database, 'sessions')).toHaveLength(3);

    const second = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW, limit: 2 });
    expect(second.sessions).toEqual({ deleted: 2, hasMore: true });
    const third = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW, limit: 2 });
    expect(third.sessions).toEqual({ deleted: 1, hasMore: false });
    expect(third.hasMore).toBe(false);
    expect(await ids(database, 'sessions')).toEqual([]);

    const empty = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW, limit: 2 });
    expect(empty.deleted).toBe(0);
    expect(empty.hasMore).toBe(false);
  });

  it('reports no more rows when exactly limit rows were eligible', async () => {
    const database = createDatabase();
    const server = createServer(database);
    await addSession(database, 'session-0', old);
    await addSession(database, 'session-1', old);

    const result = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW, limit: 2 });

    expect(result.sessions).toEqual({ deleted: 2, hasMore: false });
  });

  it('can be retried after a storage failure without deleting other rows', async () => {
    const database = createDatabase();
    await addSession(database, 'expired-old', old);
    await addSession(database, 'active-old', { ...old, expiresAt: new Date(NOW.getTime() + DAY_MS) });
    let failures = 1;
    const flaky = new Proxy(database, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== 'deleteMany' || typeof value !== 'function') {
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return async (params: unknown) => {
          if (failures > 0) {
            failures -= 1;
            throw new Error('storage unavailable');
          }
          return value.call(target, params);
        };
      }
    }) as Database;
    const server = createServer(flaky);

    await expect(server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW })).rejects.toThrow(
      'storage unavailable'
    );
    expect(await ids(database, 'sessions')).toEqual(['active-old', 'expired-old']);

    const retried = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW });
    expect(retried.sessions.deleted).toBe(1);
    expect(await ids(database, 'sessions')).toEqual(['active-old']);
  });

  it('keeps a row whose expiry was extended after it was selected', async () => {
    const database = createDatabase();
    await addChallenge(database, 'extended', old);
    let selections = 0;
    let deletes = 0;
    const racing = new Proxy(database, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === 'deleteMany' && typeof value === 'function') {
          return async (params: unknown) => {
            deletes += 1;
            return value.call(target, params);
          };
        }
        if (property !== 'findMany' || typeof value !== 'function') {
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return async (params: { model: string; limit?: number }) => {
          const rows = await value.call(target, params);
          // The first otp_challenges read is the oldest-live lookup (it finds
          // nothing, the row is already expired). The second is the batch
          // selection; extend the row right after it, so this test depends
          // on that read order.
          if (params.model === 'otp_challenges') selections += 1;
          if (params.model === 'otp_challenges' && selections === 2) {
            await target.update({
              model: 'otp_challenges',
              namespace: 'authfn',
              where: [{ field: 'id', operator: 'eq', value: 'extended' }],
              data: { expiresAt: new Date(NOW.getTime() + DAY_MS) }
            });
          }
          return rows;
        };
      }
    }) as Database;
    const server = createServer(racing);

    const result = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW });

    expect(selections).toBe(2);
    expect(deletes).toBe(1);
    expect(result.plugins.emailOtp?.deleted).toBe(0);
    expect(await ids(database, 'otp_challenges')).toEqual(['extended']);
  });

  it('keeps challenges that still count toward the per-email limits', async () => {
    const database = createDatabase();
    const server = createServer(database);
    const hourBefore = new Date(NOW.getTime() - 30 * 60_000);
    await addChallenge(database, 'inside-window', {
      createdAt: hourBefore,
      expiresAt: new Date(hourBefore.getTime() + 600_000)
    });
    await addSession(database, 'inside-window', {
      createdAt: hourBefore,
      expiresAt: new Date(hourBefore.getTime() + 600_000)
    });

    // A cutoff of "now" would reach a challenge inside the default one-hour window.
    await server.pruneExpiredAuthRecords({ createdBefore: NOW, now: NOW });

    expect(await ids(database, 'otp_challenges')).toEqual(['inside-window']);
    expect(await ids(database, 'sessions')).toEqual([]);
  });

  it('never treats a time later than the server clock as now', async () => {
    const database = createDatabase();
    const server = createServer(database);
    const created = new Date(Date.now() - 60 * DAY_MS);
    await addSession(database, 'still-active', {
      createdAt: created,
      expiresAt: new Date(Date.now() + DAY_MS)
    });

    const result = await server.pruneExpiredAuthRecords({
      createdBefore: new Date(Date.now() - 30 * DAY_MS),
      now: new Date(Date.now() + 10 * DAY_MS)
    });

    expect(result.deleted).toBe(0);
    expect(await ids(database, 'sessions')).toEqual(['still-active']);
  });

  it('keeps a challenge younger than a day and prunes older ones', async () => {
    const database = createDatabase();
    const server = createServer(database);
    const young = new Date(NOW.getTime() - 2 * 3_600_000);
    const older = new Date(NOW.getTime() - 2 * DAY_MS);
    for (const [id, createdAt] of [['young', young], ['older', older]] as const) {
      await addChallenge(database, id, { createdAt, expiresAt: new Date(createdAt.getTime() + 600_000) });
    }

    await server.pruneExpiredAuthRecords({ createdBefore: NOW, now: NOW });

    expect(await ids(database, 'otp_challenges')).toEqual(['young']);
  });

  it('keeps a newer expired challenge while an older one is still live', async () => {
    const database = createDatabase();
    const server = createServer(database);
    const longAgo = new Date(NOW.getTime() - 3 * DAY_MS);
    const email = 'same-inbox@example.com';
    // A 4-day code, then a newer 10-minute code for the same inbox that has
    // already expired and is past the one-day floor.
    await addChallenge(database, 'a-older-live', {
      email,
      createdAt: longAgo,
      expiresAt: new Date(longAgo.getTime() + 4 * DAY_MS)
    });
    await addChallenge(database, 'b-newer-expired', {
      email,
      createdAt: new Date(longAgo.getTime() + 600_000),
      expiresAt: new Date(longAgo.getTime() + 1_200_000)
    });

    await server.pruneExpiredAuthRecords({ createdBefore: NOW, now: NOW });

    expect(await ids(database, 'otp_challenges')).toEqual(['a-older-live', 'b-newer-expired']);
  });

  it('prunes only sessions when no plugin stores expiring records', async () => {
    const database = createDatabase();
    const server = createServer(database, 'authfn', false);
    await addSession(database, 'expired-old', old);

    const result = await server.pruneExpiredAuthRecords({ createdBefore: CUTOFF, now: NOW });

    expect(result).toEqual({
      deleted: 1,
      hasMore: false,
      sessions: { deleted: 1, hasMore: false },
      plugins: {}
    });
  });

  it('rejects invalid input before touching storage', async () => {
    const database = createDatabase();
    const server = createServer(database);
    for (const input of [
      { createdBefore: 'yesterday' as unknown as Date },
      { createdBefore: new Date('invalid') },
      { createdBefore: CUTOFF, limit: 0 },
      { createdBefore: CUTOFF, limit: 1.5 },
      { createdBefore: CUTOFF, limit: 1001 },
      { createdBefore: CUTOFF, now: new Date('invalid') },
      { createdBefore: CUTOFF, now: null as unknown as Date },
      { createdBefore: CUTOFF, limit: null as unknown as number }
    ]) {
      await expect(server.pruneExpiredAuthRecords(input)).rejects.toMatchObject({
        code: 'AUTHFN_VALIDATION_ERROR'
      });
    }
  });
});
