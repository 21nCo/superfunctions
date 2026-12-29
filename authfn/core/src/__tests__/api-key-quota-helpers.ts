import { drizzle } from 'drizzle-orm/better-sqlite3';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { getSchema, type BillFnConfig } from '../../../../billfn/core/src/index.js';
import type { ApiKeyQuotaAdmissionOptions } from '../core/api-key-quota-admission.js';
import type { ApiKeyAdmission, VerifiedApiKey } from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { openMemorySqlite, postApiKeyVerification } from './api-key-helpers.js';
import { start } from './api-key-limit-helpers.js';

export { billing, resource } from './billfn-fixture.js';
export const SERVICE_ERROR = { code: 'AUTHFN_INTERNAL_ERROR', status: 500, message: 'The API key could not be admitted' };

type Billing = ApiKeyQuotaAdmissionOptions['billing'];

/** What BillFn answers when it makes a reservation. */
export const GRANT = { reservationId: 'usr_test', state: 'active', repeated: false } as const;

/** Something in place of BillFn; what a test does not give is never called there. */
export const source = (reserveUsage: Billing['reserveUsage'], settle: Partial<Billing> = {}): Billing => {
  const unused = async () => { throw new Error('Not expected in this test'); };
  return { commitUsage: unused, releaseUsage: unused, getUsageQuota: unused, ...settle, reserveUsage };
};

/** BillFn's own tables on SQLite. */
export function sqliteBillingDatabase(): BillFnConfig['db'] {
  const { schemas } = getSchema();
  const tables = Object.fromEntries(schemas.map(({ modelName, fields }) => [
    modelName,
    sqliteTable(modelName, Object.fromEntries(Object.entries(fields).map(([name, { type }]) => [
      name, type === 'number' ? integer(name) : type === 'json' ? text(name, { mode: 'json' }) : text(name)
    ])))
  ]));
  const sqlite = openMemorySqlite();
  for (const { modelName, fields, indexes = [] } of schemas) {
    const columns = Object.entries(fields).map(([name, { type, required, unique }]) =>
      `"${name}" ${type === 'number' ? 'INTEGER' : 'TEXT'}${required ? ' NOT NULL' : ''}${unique ? ' UNIQUE' : ''}`);
    sqlite.exec(`CREATE TABLE "${modelName}" (${columns.join(', ')})`);
    for (const index of indexes) {
      sqlite.exec(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX "${index.name}" ON "${modelName}" (${index.fields.map((name) => `"${name}"`).join(', ')})`);
    }
  }
  return drizzleAdapter({ db: drizzle(sqlite, { schema: tables }), dialect: 'sqlite' }) as never;
}

export const keyOf = (userId: string | null, externalIdentity: string | null = null): VerifiedApiKey =>
  ({ keyId: 'key_test', userId, externalIdentity, expiresAt: null });

/** A server whose keys are checked by `step`; `check` gives the code, `post` the answer of the route. */
export async function serve(step: ApiKeyAdmission, cache = false) {
  const context = await start(cache);
  const config: AuthFnRuntimeConfig = { ...context.config, apiKeyAdmission: step };
  return {
    ...context, config,
    check: (secret: string) => context.verify(secret, config),
    async post(secret: string) {
      const { status, body, text } = await postApiKeyVerification(
        config, { authorization: `Bearer ${context.rootSecret}` }, JSON.stringify({ secret })
      );
      return { status, code: body.data?.code ?? body.error?.code ?? body.code, text, body };
    }
  };
}
