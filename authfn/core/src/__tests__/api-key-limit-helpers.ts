import Database from 'better-sqlite3';
import { afterEach, vi } from 'vitest';
import { createSqlAtomicKVStore, SQL_ATOMIC_KV_DDL, type SqlAtomicKVStore } from '../../../../packages/db/src/adapters/sql-kv/index.js';
import { createApiKeyRateLimitAdmission, type ApiKeyRateLimitAdmissionOptions } from '../core/api-key-limit-admission.js';
import {
  authenticateRootApiKey,
  createApiKey,
  issueRootApiKey,
  setApiKeyRateLimit,
  verifyApiKey,
  type ApiKeyRateLimitConfig
} from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { createDatabase, NOW, setup } from './api-key-helpers.js';

export const OPERATOR = { operator: true } as const;
export const LIMITS: ApiKeyRateLimitConfig = { maxLimit: 100, minWindowSeconds: 1, default: { limit: 2, windowSeconds: 60 } };
export const now = () => NOW;

const open: Database.Database[] = [];
afterEach(() => {
  vi.useRealTimers();
  open.splice(0).forEach((sqlite) => sqlite.close());
});

/** The store a host shares between its servers, on SQLite. */
export function sqlStore(): SqlAtomicKVStore {
  const sqlite = new Database(':memory:');
  open.push(sqlite);
  sqlite.exec(SQL_ATOMIC_KV_DDL.sqlite);
  return createSqlAtomicKVStore({
    dialect: 'sqlite',
    query: async (sql, params) => {
      const statement = sqlite.prepare<unknown[], { value?: string | null; updated?: '0' | '1' }>(sql);
      const bindings = Object.fromEntries(params.map((value, index) => [index + 1, value]));
      if (statement.reader) return statement.all(bindings);
      statement.run(bindings);
      return [];
    }
  });
}

/** Customer keys, an installation root key that covers them all, and servers that share one store. */
export async function start(cache = false, options: Partial<ApiKeyRateLimitAdmissionOptions> = {}, limits = LIMITS) {
  const context = await setup({ database: createDatabase('sqlite') });
  const atomicStore = options.atomicStore ?? sqlStore();
  const base: AuthFnRuntimeConfig = { ...context.config, apiKeyVerificationCache: cache, apiKeyRateLimit: limits };
  const server = (changes: Partial<AuthFnRuntimeConfig> = {}): AuthFnRuntimeConfig => {
    const config = { ...base, ...changes };
    return { ...config, apiKeyAdmission: createApiKeyRateLimitAdmission(config, { ...options, atomicStore }) };
  };
  const config = server();
  const issue = (userId: string | null = context.ada.id, externalIdentity?: string) =>
    createApiKey(config, { userId, externalIdentity, name: 'test-key', scopes: ['docs:read'] }, { now });
  const { secret: rootSecret } = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope: { type: 'installation' } }, { now });
  const root = (await authenticateRootApiKey(config, rootSecret, { now }))!;
  const verify = async (secret: string, through = config) => (await verifyApiKey(through, root, secret, { now })).code;
  const codes = async (secret: string, count: number) => {
    const seen: string[] = [];
    for (let index = 0; index < count; index += 1) seen.push(await verify(secret));
    return seen;
  };
  const limit = (keyId: string, value: number, windowSeconds = 60) =>
    setApiKeyRateLimit(config, OPERATOR, keyId, { limit: value, windowSeconds });
  return { ...context, atomicStore, server, config, issue, root, rootSecret, verify, codes, limit };
}
