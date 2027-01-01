import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as workspaceSqlKv from '../../../../packages/db/src/adapters/sql-kv/index.js';
// Throws when SUPERFUNCTIONS_DB_TEST_POSTGRES_REQUIRED is 1 and there is no server URL.
import { connectionString, createPool } from '../../../../packages/db/test-support/postgres-fixture.js';
import { createApiKeyRateLimitAdmission } from '../core/api-key-limit-admission.js';
import { getApiKeyRateLimitStatus } from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { OPERATOR, start } from './api-key-limit-helpers.js';
import { dbVariants, publishedDbEntry } from './published-db.js';

const SERVERS = 4;
const REQUESTS = 120;
const LIMIT = 20;

describe.skipIf(!connectionString).each(dbVariants)('per-key limits on a shared PostgreSQL store ($source)', ({ published }) => {
  let pools: Array<ReturnType<typeof createPool>> = [];
  let drop = async () => {};
  let sqlKv: typeof workspaceSqlKv;

  beforeAll(async () => {
    // This suite admits single requests. Weighted-cost cases use a store with incrIfAtMost.
    sqlKv = published ? await import(/* @vite-ignore */ publishedDbEntry('adapters/sql-kv')) : workspaceSqlKv;
    const admin = createPool();
    const database = `authfn_limit_${randomUUID().replaceAll('-', '')}`;
    drop = async () => {
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.end();
    };
    await admin.query(`CREATE DATABASE ${database}`);
    pools = Array.from({ length: SERVERS }, () => createPool(database));
    await pools[0]!.query(sqlKv.SQL_ATOMIC_KV_DDL.postgres);
  });
  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    await drop();
  });

  it('never admits more than the limit for requests at once through several servers', async () => {
    const { config, issue, limit, verify } = await start();
    const { keyId, secret } = await issue();
    await limit(keyId, LIMIT, 3_600);
    // Each server has its own connections and its own limiter.
    const servers = pools.map((pool): AuthFnRuntimeConfig => ({
      ...config,
      apiKeyAdmission: createApiKeyRateLimitAdmission(config, {
        atomicStore: sqlKv.createSqlAtomicKVStore({ dialect: 'postgres', query: async (sql, params) => (await pool.query(sql, params)).rows })
      })
    }));
    const status = (server: number) => getApiKeyRateLimitStatus(servers[server]!, OPERATOR, keyId);
    expect(await status(0)).toEqual({ limit: LIMIT, windowSeconds: 3_600, remaining: LIMIT, resetAt: null });

    const answers = await Promise.all(Array.from({ length: REQUESTS }, (_, index) =>
      verify(secret, servers[index % SERVERS]).catch((error: { code: string }) => error.code)));
    let allowed = answers.filter((code) => code === 'allowed').length;
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThanOrEqual(LIMIT);
    // A server that loses too many races fails the check instead of guessing.
    expect(answers.filter((code) => !['allowed', 'rate_limited', 'AUTHFN_INTERNAL_ERROR'].includes(code))).toEqual([]);

    // Every admitted request was counted, and one after the other the rest of the limit is still there.
    expect(await status(1)).toMatchObject({ remaining: LIMIT - allowed });
    while (await verify(secret, servers[allowed % SERVERS]) === 'allowed') allowed += 1;
    expect(allowed).toBe(LIMIT);
    for (let server = 0; server < SERVERS; server += 1) {
      expect(await status(server)).toMatchObject({ remaining: 0 });
      expect(await verify(secret, servers[server])).toBe('rate_limited');
    }
  });
});
